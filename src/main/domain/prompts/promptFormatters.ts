import { GENRE_PRESETS } from '@shared/presets/genres';
import type { GenrePresetId, PovMode } from '@shared/types/domain';
import type { SceneBeat } from '@shared/contracts/pipeline';

export function formatGenreLabel(genrePreset: GenrePresetId): string {
  const preset = GENRE_PRESETS[genrePreset];
  return `${preset.label}（${preset.id}）— 节奏要点：${preset.pacingNotes}`;
}

export function formatPovLabel(povMode: PovMode): string {
  switch (povMode) {
    case 'third_limited':
      return '第三人称限制视角（third_limited）';
    case 'first_person':
      return '第一人称视角（first_person）';
    case 'third_omniscient':
      return '第三人称全知视角（third_omniscient）';
  }
}

export function formatSceneBeats(beats: readonly SceneBeat[]): string {
  if (beats.length === 0) {
    return '（未提供场景节拍）';
  }
  return beats
    .map((beat) => {
      const chars =
        beat.characters_present.length > 0
          ? beat.characters_present.join('、')
          : '未指定';
      const forbidden =
        beat.forbidden_spoilers.length > 0
          ? beat.forbidden_spoilers.join('；')
          : '无';
      return [
        `### 节拍 ${beat.beat_index}（预计 ${beat.target_words} 字）`,
        `- 场景与时间：${beat.scene_location}`,
        `- 视角人物：${beat.pov_character || '主视角人物'}`,
        `- 出场角色：${chars}`,
        `- 目标与冲突：${beat.goal_and_conflict}`,
        `- 信息增量：${beat.information_delta || '无'}`,
        `- 禁剧透/越界边界：${forbidden}`
      ].join('\n');
    })
    .join('\n\n');
}
