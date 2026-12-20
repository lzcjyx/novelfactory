import type { BookRepositoryPort } from '@main/domain/ports';
import type {
  ArcChunkSummaryRecord,
  CharacterDynamicState,
  ForeshadowingRecord,
  RollbackReport,
  TimelineEventRecord
} from '@shared/types/domain';
import { CharacterStateService } from './characterStateService';

export interface RestoredWorldState {
  asOfChapterIndex: number;
  characterStates: Map<string, CharacterDynamicState>;
  activeForeshadowing: ForeshadowingRecord[];
  resolvedForeshadowing: ForeshadowingRecord[];
  timelineEvents: TimelineEventRecord[];
  arcChunkSummaries: ArcChunkSummaryRecord[];
}

export class RollbackService {
  constructor(
    private readonly characterStateService: CharacterStateService = new CharacterStateService()
  ) {}

  getWorldStateBeforeChapter(
    repo: BookRepositoryPort,
    chapterIndex: number
  ): RestoredWorldState {
    if (!Number.isInteger(chapterIndex) || chapterIndex < 1) {
      throw new Error(
        `Invalid chapterIndex "${chapterIndex}". Expected integer >= 1.`
      );
    }

    const asOfChapterIndex = chapterIndex - 1;
    const characterStates =
      this.characterStateService.getAllCharacterStatesBeforeChapter(
        repo,
        chapterIndex
      );

    const allForeshadowing = repo
      .listForeshadowing()
      .filter((item) => item.plantedChapterIndex <= asOfChapterIndex);

    const activeForeshadowing = allForeshadowing.filter(
      (item) => item.status === 'open' || item.status === 'hinted'
    );
    const resolvedForeshadowing = allForeshadowing.filter(
      (item) => item.status === 'resolved'
    );

    const timelineEvents = repo.listTimelineEvents(asOfChapterIndex);
    const arcChunkSummaries = repo
      .listAllArcChunkSummaries()
      .filter((summary) => summary.endChapter <= asOfChapterIndex);

    return {
      asOfChapterIndex,
      characterStates,
      activeForeshadowing,
      resolvedForeshadowing,
      timelineEvents,
      arcChunkSummaries
    };
  }

  rollbackToChapter(
    repo: BookRepositoryPort,
    targetChapterIndex: number,
    options: {
      resetChapters?: boolean;
      deleteFutureVersions?: boolean;
    } = {}
  ): {
    report: RollbackReport;
    restoredWorldState: RestoredWorldState;
  } {
    return repo.transaction(() => {
      const report = repo.rollbackToChapter(targetChapterIndex, options);
      const restoredWorldState = this.getWorldStateBeforeChapter(
        repo,
        targetChapterIndex
      );
      return {
        report,
        restoredWorldState
      };
    });
  }
}
