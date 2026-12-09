import type { LibraryBundle, LibraryCollection } from "../../types";
import type { HomePendingFact } from "../home/home-metrics";
import { MyFilesView, type MyFilesViewProps } from "./MyFilesView";

type LegacyLibraryPageProps = MyFilesViewProps & {
  collections?: LibraryCollection[];
  onCreateCollection?: (name: string, sourceIds?: number[]) => Promise<void>;
  onRenameCollection?: (id: number, name: string) => Promise<void>;
  onDeleteCollection?: (id: number) => Promise<void>;
  onUpdateCollectionSources?: (id: number, sourceIds: number[], action: "add" | "remove") => Promise<void>;
  pendingFacts?: HomePendingFact[];
  confirmedFacts?: LibraryBundle["facts"];
  onReviewFact?: (id: number, action: "confirm" | "reject") => void | Promise<void>;
};

/**
 * 向后兼容的文件库包装组件：将旧入口调用转发至拆分后的 MyFilesView。
 */
export function LibraryPage({
  collections: _collections,
  onCreateCollection: _onCreateCollection,
  onRenameCollection: _onRenameCollection,
  onDeleteCollection: _onDeleteCollection,
  onUpdateCollectionSources: _onUpdateCollectionSources,
  pendingFacts: _pendingFacts,
  confirmedFacts: _confirmedFacts,
  onReviewFact: _onReviewFact,
  ...filesProps
}: LegacyLibraryPageProps) {
  return <MyFilesView {...filesProps} />;
}
