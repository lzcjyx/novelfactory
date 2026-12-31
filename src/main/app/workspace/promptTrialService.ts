import { randomUUID } from 'node:crypto';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { reviewContinuity, type ContinuityFrame } from '@main/domain/memory/continuity';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { findMentionedCharacterIds, parseBeatsJson, parseStyleBannedPhrases } from '@main/domain/pipeline/chapterPipelineHelpers';
import { buildSinglePassWriterPrompt } from '@main/domain/pipeline/sceneWriter';
import { isTruncatedFinishReason } from '@main/domain/pipeline/sceneWriterHelpers';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import { buildBuiltinRecord, buildPresetTemplate, PROMPT_PRESETS, validatePromptTemplate } from '@main/domain/prompts';
import { analyzeStyle, computeStyleFingerprint } from '@main/domain/style';
import { AiGatewayError } from '@main/infra/ai/errors';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import { calculateUsageCostUsd } from '@main/infra/ai/pricing';
import { HybridRetriever } from '@main/infra/retrieval';
import { SceneBeatSchema } from '@shared/contracts/pipeline';
import { checkPlantEvidence, type PlantTask } from '@shared/utils/plantEvidence';
import type {
  AdoptPromptTrial, PreparePromptTrial, PromptTrialPreview, PromptTrialRef,
  PromptTrialResult, RunPromptTrial, TrialOutcome, TrialSource, TrialTemplate
} from '@shared/contracts/promptTrial';
import type { ModelBinding, PovMode, PromptTemplateRecord } from '@shared/types/domain';
import { savePromptTemplateImpl } from './promptAndStyleService';
import { getDbTotalChanges, type OpenedBookContext } from './types';

const WRITER = 'prose_scene_writer';
const TTL_MS = 15 * 60_000;
type Side = 'a' | 'b';
interface Variant {
  template: TrialTemplate;
  prompt: { systemPrompt: string; userPrompt: string };
  label: string;
  inputTokens: number;
  active: boolean;
}

interface Trial {
  id: string;
  ctx: OpenedBookContext;
  chapterId: string;
  chapterIndex: number;
  revision: string;
  active: PromptTemplateRecord;
  binding: ModelBinding;
  routeKey: string;
  priced: boolean;
  povMode: PovMode;
  banned: string[];
  plantTasks: PlantTask[];
  continuity?: ContinuityFrame;
  variants: Record<Side, Variant>;
  state: 'prepared' | 'running' | 'finished';
  eligible: Set<Side>;
  controller: AbortController;
  expires: ReturnType<typeof setTimeout>;
}

function sameTemplate(a: TrialTemplate, b: TrialTemplate) {
  return a.systemTemplate === b.systemTemplate && a.userTemplate === b.userTemplate;
}

function bookRevision(ctx: OpenedBookContext): string {
  // total_changes covers this connection, data_version catches a second SQLite writer.
  return `${getDbTotalChanges(ctx.db)}:${ctx.db.pragma('data_version', { simple: true })}`;
}

function resolveTemplate(choice: TrialSource, active: PromptTemplateRecord, draft?: TrialTemplate) {
  if (choice === 'active') return { template: active, label: '本书生效版' };
  if (choice === 'draft') {
    if (!draft) throw new Error('没有可试跑的编辑区草稿。');
    return { template: { ...draft }, label: '编辑区草稿' };
  }
  return {
    template: { ...buildPresetTemplate(WRITER, choice), presetId: choice },
    label: PROMPT_PRESETS[choice].label
  };
}

// A failed candidate is data, not a failed IPC call. Never send raw provider responses,
// headers, API keys or reasoning text back as part of a comparison.
function failure(error: unknown, cancelled: boolean): TrialOutcome {
  const gateway = error instanceof AiGatewayError ? error : null;
  const reasons: Record<string, string> = {
    ABORTED: '已取消', AUTH_ERROR: '鉴权失败，请检查供应商密钥。',
    RATE_LIMIT: '供应商限流，请稍后再试。', TIMEOUT: '请求超时。', NETWORK_ERROR: '无法连接模型服务。',
    INVALID_REQUEST: '模型拒绝了请求，请检查模型参数与上下文长度。', SERVER_ERROR: '模型服务暂时不可用。'
  };
  return {
    ok: false,
    error: cancelled ? '已取消' : reasons[gateway?.code ?? ''] ?? '生成失败，请检查写手模型配置。',
    costUsd: gateway?.costUsd || null
  };
}

/** Short-lived main-process snapshots. No planner, auto-expansion, critic, extraction or version writes. */
export class PromptTrialService {
  private readonly trials = new Map<string, Trial>();

  constructor(
    private readonly globalRepo: GlobalRepositoryPort,
    private readonly router: Pick<ModelRouter, 'generateTextOnce'>
  ) {}

  private activeTemplate(ctx: OpenedBookContext) {
    return ctx.repo.getPromptOverride(WRITER) ?? this.globalRepo.getPromptTemplate?.(WRITER) ?? buildBuiltinRecord(WRITER);
  }

  private route() {
    const primary = this.globalRepo.getAgentRoute('writer')?.primary;
    if (!primary) throw new Error('请先在「模型路由」配置并保存写手主模型。');
    const provider = this.globalRepo.getProviderMeta(primary.providerId);
    if (!provider?.isEnabled) throw new Error('写手主供应商不可用。对照试跑不会切换备用模型。');
    const binding = { ...primary, maxOutputTokens: Math.min(primary.maxOutputTokens ?? 8192, 16_384) };
    const pricing = this.globalRepo.getPricing(provider.providerType, binding.model);
    const priced = pricing.inputPerMillionUsd > 0 || pricing.outputPerMillionUsd > 0;
    const key = JSON.stringify([binding, provider.providerType, provider.updatedAt, provider.baseUrl, pricing]);
    return { binding, key, pricing, priced, name: provider.name };
  }

  private checkBook(ctx: OpenedBookContext) {
    if (!ctx.db.open || ctx.pipelineRunner.isBookLocked(ctx.bookId)) {
      throw new Error('请先打开书籍并等待本书流水线结束或暂停。');
    }
  }

  async prepare(ctx: OpenedBookContext, input: PreparePromptTrial): Promise<PromptTrialPreview> {
    this.checkBook(ctx);
    const { repo, bookId } = ctx;
    if (bookId !== input.bookId) throw new Error('书籍不匹配。');
    if (this.trials.get(bookId)?.state === 'running') throw new Error('本书已有试跑进行中。');
    const revision = bookRevision(ctx);
    const book = repo.getBook(bookId);
    const chapter = repo.getChapter(input.chapterId);
    if (!book || !chapter || repo.getVolume(chapter.volumeId)?.bookId !== bookId) {
      throw new Error('请选择当前书籍中的章节。');
    }
    const checked = SceneBeatSchema.array().safeParse(parseBeatsJson(chapter.beatsJson));
    const beats = checked.success ? checked.data : [];
    if (!beats.length && !chapter.outlineBrief.trim()) throw new Error('请先为本章填写细纲或节拍。');
    const route = this.route();
    const active = this.activeTemplate(ctx);
    // Local FTS only: quoting a price must never send book data to an embedding or reranking API.
    const assembler = new ContextAssembler(repo, { retriever: new HybridRetriever(repo) });
    const { promptVariables, manifest } = await assembler.assemble({
      bookId, chapterIndex: chapter.chapterIndex, chapterTitle: chapter.title,
      chapterOutlineBrief: chapter.outlineBrief, beats, persistLoreActivationState: false,
      featuredCharacterIds: findMentionedCharacterIds(repo.listCharacters(),
        `${chapter.title}\n${chapter.outlineBrief}\n${JSON.stringify(beats)}`),
      totalInputBudgetTokens: input.inputBudgetTokens, tokenModelId: route.binding.model
    });
    this.checkBook(ctx);
    if (bookRevision(ctx) !== revision) throw new Error('书籍内容已变化，请重新估算。');
    const build = (choice: TrialSource): Variant => {
      const { template, label } = resolveTemplate(choice, active, input.draft);
      const valid = validatePromptTemplate(WRITER, template.systemTemplate, template.userTemplate);
      if (!valid.valid) throw new Error(`${label}存在未知变量：${[...valid.unknownSystemVars, ...valid.unknownUserVars].join('、')}`);
      if (valid.missingUserVars.includes('chapter_beats_formatted')) {
        throw new Error(`${label}缺少 {{chapter_beats_formatted}}，无法向写手传递本章任务。`);
      }
      const { prompt } = buildSinglePassWriterPrompt(
        { book, chapter, beats, promptVariables }, template, beats.length ? undefined : chapter.outlineBrief
      );
      const inputTokens = estimateTokenCount(`${prompt.systemPrompt}\n${prompt.userPrompt}`, { modelId: route.binding.model });
      return { template, label, prompt, inputTokens, active: sameTemplate(template, active) };
    };
    const a = build(input.a);
    const b = build(input.b);
    if (a.prompt.systemPrompt === b.prompt.systemPrompt && a.prompt.userPrompt === b.prompt.userPrompt) {
      throw new Error('两套模板渲染后的内容完全相同，请更换一侧再试。');
    }
    const existing = this.trials.get(bookId);
    if (existing?.state === 'running') throw new Error('本书已有试跑进行中。');
    if (existing) this.cancel({ bookId, trialId: existing.id });
    const trialId = randomUUID();
    const expires = setTimeout(() => this.cancel({ bookId, trialId }), TTL_MS);
    expires.unref();
    this.trials.set(bookId, {
      id: trialId, ctx, chapterId: chapter.id, chapterIndex: chapter.chapterIndex,
      revision, active, binding: route.binding, routeKey: route.key, priced: route.priced,
      povMode: book.povMode, banned: parseStyleBannedPhrases(book.styleProfileJson),
      plantTasks: promptVariables.plant_tasks ?? [],
      continuity: promptVariables.continuity_frame,
      variants: { a, b }, state: 'prepared', eligible: new Set(), controller: new AbortController(), expires
    });
    const promptTokens = a.inputTokens + b.inputTokens;
    const completionTokens = 2 * route.binding.maxOutputTokens;
    const describe = ({ label, inputTokens, active }: Variant) => ({ label, inputTokens, active });
    return {
      bookId, trialId, chapterIndex: chapter.chapterIndex, chapterTitle: chapter.title,
      versionNo: chapter.activeVersionId ? repo.getChapterVersion(chapter.activeVersionId)?.versionNo ?? null : null,
      targetWords: book.targetChapterWords, beatCount: beats.length, memoryCount: manifest.ragChunks.length,
      provider: route.name, model: route.binding.model, temperature: route.binding.temperature ?? null,
      thinking: route.binding.thinking?.enabled === false ? 'off' : route.binding.thinking?.level ?? null,
      maxOutputTokens: route.binding.maxOutputTokens,
      estimatedUsd: route.priced ? calculateUsageCostUsd({
        promptTokens, completionTokens, reasoningTokens: 0, cachedTokens: 0, totalTokens: promptTokens + completionTokens
      }, route.pricing) : null,
      a: describe(a), b: describe(b)
    };
  }

  private get(ctx: OpenedBookContext, ref: PromptTrialRef): Trial {
    const trial = this.trials.get(ref.bookId);
    if (!trial || trial.id !== ref.trialId || trial.ctx !== ctx) throw new Error('对照快照已失效，请重新估算。');
    this.checkBook(ctx);
    return trial;
  }

  private checkTemplate(trial: Trial) {
    const current = this.activeTemplate(trial.ctx);
    if (current.scope !== trial.active.scope || current.versionNo !== trial.active.versionNo || !sameTemplate(current, trial.active)) {
      throw new Error('生效模板已更新，请重新比较，以免覆盖新版本。');
    }
  }

  private async generate(trial: Trial, side: Side): Promise<TrialOutcome> {
    const { controller, binding, ctx } = trial;
    const { systemPrompt, userPrompt } = trial.variants[side].prompt;
    const start = Date.now();
    try {
      const result = await this.router.generateTextOnce('writer', binding, {
        systemPrompt, userPrompt, abortSignal: controller.signal,
        metadata: { bookId: ctx.bookId, agentRole: 'writer' }
      });
      const costUsd = trial.priced && result.usage.totalTokens > 0 ? result.costUsd : null;
      if (controller.signal.aborted) return { ok: false, error: '已取消', costUsd };
      const prose = result.text.trim();
      if (!prose) return { ok: false, error: '模型未返回正文。', costUsd };
      const style = analyzeStyle({ prose, povMode: trial.povMode, customBannedPhrases: trial.banned });
      const stats = computeStyleFingerprint([{ chapterIndex: trial.chapterIndex, contentMd: prose }]);
      const truncated = isTruncatedFinishReason(result.finishReason);
      if (!truncated) trial.eligible.add(side);
      return {
        ok: true, prose, model: result.model, truncated, words: style.wordCount,
        avgSentenceLength: stats.avgSentenceLength, dialogueRatio: stats.dialogueRatio,
        banned: style.bannedPhraseHits.map(({ phrase, count }) => ({ phrase, count })),
        plantEvidence: checkPlantEvidence(trial.plantTasks, prose),
        continuitySignals: reviewContinuity(trial.continuity, prose),
        inputTokens: result.usage.promptTokens, outputTokens: result.usage.completionTokens,
        costUsd, elapsedMs: Date.now() - start
      };
    } catch (error) { return failure(error, controller.signal.aborted); }
  }

  async run(ctx: OpenedBookContext, input: RunPromptTrial): Promise<PromptTrialResult> {
    const trial = this.get(ctx, input);
    if (input.confirmed !== true || trial.state !== 'prepared') throw new Error('请重新估算并确认本次费用。');
    this.checkTemplate(trial);
    if (this.route().key !== trial.routeKey || bookRevision(ctx) !== trial.revision) {
      throw new Error('模型、单价或书籍内容已变化，请重新估算。');
    }
    trial.state = 'running';
    trial.expires.refresh();
    const [a, b] = await Promise.all([this.generate(trial, 'a'), this.generate(trial, 'b')]);
    trial.state = 'finished';
    if (!trial.controller.signal.aborted) trial.expires.refresh();
    return { a, b, cancelled: trial.controller.signal.aborted };
  }

  adopt(ctx: OpenedBookContext, input: AdoptPromptTrial) {
    const trial = this.get(ctx, input);
    if (trial.state !== 'finished' || !trial.eligible.has(input.side)) throw new Error('只能采纳成功且完整的试跑方案。');
    this.checkTemplate(trial);
    const { template, label } = trial.variants[input.side];
    const saved = savePromptTemplateImpl({
      globalRepo: this.globalRepo, ctx, scope: 'book', promptKey: WRITER,
      presetId: template.presetId, systemTemplate: template.systemTemplate, userTemplate: template.userTemplate,
      note: `第 ${trial.chapterIndex} 章 A/B 试跑 · ${input.side.toUpperCase()} · ${label}`
    });
    this.cancel(input);
    return { versionNo: saved.versionNo };
  }

  cancel(ref: PromptTrialRef) {
    const trial = this.trials.get(ref.bookId);
    if (!trial || trial.id !== ref.trialId) return;
    this.trials.delete(ref.bookId);
    clearTimeout(trial.expires);
    trial.controller.abort();
  }

  dispose() {
    for (const [bookId, trial] of this.trials) this.cancel({ bookId, trialId: trial.id });
  }
}
