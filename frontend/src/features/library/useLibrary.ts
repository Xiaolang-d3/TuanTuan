import { useRef, useState } from "react";
import { createApiClient, fetchWithTimeout } from "../../api/client";
import { sessionHeaders } from "../../api/sessionHeaders";
import type { HomePendingFact } from "../home/home-metrics";
import { emptyLibraryEditor } from "../../constants";
import type {
  KnowledgeSearchResponse,
  LibraryBundle,
  LibraryCollection,
  LibraryFolder,
  LibraryKnowledgeItem,
  LibraryOrganization,
  LibrarySource,
  LibrarySourceDetail
} from "../../types";

type Options = {
  fetchJson: ReturnType<typeof createApiClient>;
  apiBase: string;
  accessToken: string;
  setErrorMessage: (message: string) => void;
  setNoticeMessage: (message: string) => void;
};

export type CreateKnowledgeItemInput = {
  statement: string;
  category?: string;
  sensitivity?: "public" | "private" | "sensitive";
  status?: "pending" | "confirmed";
  source_id?: number | null;
  excerpt?: string;
  locator?: string;
};

export type EditKnowledgeItemChanges = {
  statement?: string;
  category?: string;
  sensitivity?: "public" | "private" | "sensitive";
};

function toPendingFact(fact: LibraryKnowledgeItem): HomePendingFact {
  return {
    id: fact.id,
    statement: fact.statement,
    category: fact.category,
    value: fact.value as { name?: string } | undefined,
    sourceKind: fact.source_kind,
    evidence: fact.evidence
  };
}

/**
 * 管理文件库与知识库的数据读取、文件导入、知识条目变更及附件转存状态。
 */
export function useLibrary({ fetchJson, apiBase, accessToken, setErrorMessage, setNoticeMessage }: Options) {
  const [libraryEditor, setLibraryEditor] = useState(emptyLibraryEditor);

  const [librarySources, setLibrarySources] = useState<LibrarySource[]>([]);
  const [libraryFolders, setLibraryFolders] = useState<LibraryFolder[]>([]);
  const [libraryCollections, setLibraryCollections] = useState<LibraryCollection[]>([]);

  const [confirmedKnowledge, setConfirmedKnowledge] = useState<LibraryKnowledgeItem[]>([]);
  const confirmedKnowledgeCount = confirmedKnowledge.length;

  const [sourceCount, setSourceCount] = useState(0);

  const [pendingKnowledge, setPendingKnowledge] = useState<HomePendingFact[]>([]);

  const [libraryLoaded, setLibraryLoaded] = useState(false);

  const [libraryBusy, setLibraryBusy] = useState(false);

  const [sourceImportBusy, setSourceImportBusy] = useState(false);

  const [enhancedDocumentParse, setEnhancedDocumentParse] = useState(false);

  const reviewRevision = useRef(0);

  function syncKnowledgeItem(fact: LibraryKnowledgeItem) {
    setPendingKnowledge((current) => {
      const rest = current.filter((item) => item.id !== fact.id);
      return fact.status === "pending" ? [...rest, toPendingFact(fact)].sort((a, b) => b.id - a.id) : rest;
    });
    setConfirmedKnowledge((current) => {
      const rest = current.filter((item) => item.id !== fact.id);
      return fact.status === "confirmed" ? [...rest, fact].sort((a, b) => b.id - a.id) : rest;
    });
  }

  async function refreshLibrary(): Promise<void> {
    const revision = reviewRevision.current;
    try {
      const bundle = await fetchJson<LibraryBundle>("/library");
      // 读取期间有知识条目变更完成时，重新获取包含该更新的最新快照。
      if (revision !== reviewRevision.current) return await refreshLibrary();
      const confirmedFacts = bundle.facts.filter((fact) => fact.status === "confirmed");
      const pendingFacts = bundle.facts.filter((fact) => fact.status === "pending");
      setConfirmedKnowledge(confirmedFacts);
      setSourceCount(bundle.sources.filter((source) => !source.trashed_at).length);
      setLibrarySources(bundle.sources);
      setLibraryFolders(bundle.folders || []);
      setLibraryCollections(bundle.collections || []);
      setPendingKnowledge(pendingFacts.map(toPendingFact));
      setLibraryEditor((current) => ({
        ...current,
        name: bundle.profile?.name || "",
        privacyMode: bundle.profile?.privacy_mode || "redacted"
      }));
    } finally {
      setLibraryLoaded(true);
    }
  }

  /**
   * 审核或更新待确认/已确认知识条目，并在本地同步更新状态列表。
   */
  async function reviewFact(
    id: number,
    action: "confirm" | "reject" | "edit" | "retract",
    statement?: string
  ): Promise<void> {
    const fact = await fetchJson<LibraryKnowledgeItem>(`/library/facts/${id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(statement !== undefined ? { action, statement } : { action })
    });
    reviewRevision.current += 1;
    syncKnowledgeItem(fact);
  }

  /**
   * 手动创建一条知识条目，默认按调用方指定状态同步至对应列表。
   */
  async function createKnowledgeItem(input: CreateKnowledgeItemInput): Promise<LibraryKnowledgeItem> {
    const fact = await fetchJson<LibraryKnowledgeItem>("/library/facts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, restore_existing: true })
    });
    reviewRevision.current += 1;
    syncKnowledgeItem(fact);
    if (fact.status === "confirmed" || fact.status === "pending") {
      setNoticeMessage("已新增知识条目");
      return fact;
    }
    const labels: Record<string, string> = { disputed: "已否决", retracted: "已撤回", superseded: "已合并" };
    setErrorMessage(`该条目当前为「${labels[fact.status] || fact.status}」状态，未加入列表`);
    return fact;
  }

  /**
   * 编辑知识条目内容、分类或敏感级别并保留原有确认状态。
   */
  async function editKnowledgeItem(id: number, changes: EditKnowledgeItemChanges): Promise<LibraryKnowledgeItem> {
    const fact = await fetchJson<LibraryKnowledgeItem>(`/library/facts/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes)
    });
    reviewRevision.current += 1;
    syncKnowledgeItem(fact);
    setNoticeMessage("知识条目已更新");
    return fact;
  }

  /**
   * 撤回指定知识条目并从当前列表移除。
   */
  async function retractKnowledgeItem(id: number): Promise<void> {
    await fetchJson<LibraryKnowledgeItem>(`/library/facts/${id}/retract`, {
      method: "POST"
    });
    reviewRevision.current += 1;
    setPendingKnowledge((current) => current.filter((item) => item.id !== id));
    setConfirmedKnowledge((current) => current.filter((item) => item.id !== id));
    setNoticeMessage("已撤回知识条目");
  }

  /**
   * 将源知识条目合并至目标条目并刷新知识库快照。
   */
  async function mergeKnowledgeItems(sourceId: number, targetId: number): Promise<LibraryKnowledgeItem> {
    const merged = await fetchJson<LibraryKnowledgeItem>(`/library/facts/${sourceId}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_fact_id: targetId })
    });
    reviewRevision.current += 1;
    await refreshLibrary();
    setNoticeMessage("知识条目已合并");
    return merged;
  }

  /**
   * 执行知识库混合检索（仅限已加入知识库的文档与条目）。
   */
  async function searchKnowledgeBase(
    query: string,
    collectionId?: number | null,
    limit = 10
  ): Promise<KnowledgeSearchResponse> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (collectionId != null) params.set("collection_id", String(collectionId));
    return fetchJson<KnowledgeSearchResponse>(`/library/knowledge/search?${params.toString()}`);
  }

  async function saveLibraryMetadata(): Promise<boolean> {
    setLibraryBusy(true);
    setErrorMessage("");
    try {
      await fetchJson("/library", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: libraryEditor.name.trim(),
          locale: "zh-CN",
          privacy_mode: libraryEditor.privacyMode
        })
      });
      await refreshLibrary();
      setNoticeMessage("个性化信息已保存");
      return true;
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "保存资料库失败");
      return false;
    } finally {
      setLibraryBusy(false);
    }
  }

  async function importSources(
    files: File[],
    options: { enabled: boolean; folderId?: number | null; collectionId?: number | null }
  ) {
    if (!files.length) return;
    setSourceImportBusy(true);
    setErrorMessage("");
    try {
      const form = new FormData();
      files.forEach((file) => form.append("files", file));
      form.append("mode", enhancedDocumentParse ? "enhanced" : "fast");
      form.append("privacy_mode", "redacted");
      form.append("enabled", options.enabled ? "true" : "false");
      const response = await fetchJson<{
        results: Array<{ filename: string; ok: boolean; error?: string; source?: LibrarySource }>;
      }>("/library/sources/import", {
        method: "POST",
        body: form
      });
      try {
        if (options.folderId) {
          for (const item of response.results) {
            if (item.ok && item.source)
              await fetchJson(`/library/sources/${item.source.id}/organization`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ folder_id: options.folderId })
              });
          }
        }
        if (options.collectionId) {
          const ids = response.results.filter((item) => item.ok && item.source).map((item) => item.source!.id);
          if (ids.length) await mutateCollectionSources(options.collectionId, ids, "add");
        }
      } finally {
        await refreshLibrary();
      }
      const failures = response.results.filter((item) => !item.ok);
      const succeeded = response.results.length - failures.length;
      if (failures.length) {
        const failedNames = failures
          .map((item) => (options.enabled && item.error ? `${item.filename}（${item.error}）` : item.filename))
          .join("、");
        setErrorMessage(
          options.enabled
            ? `${succeeded} 个文件已加入知识库，${failures.length} 个失败：${failedNames}`
            : `${succeeded} 个文件已保存到我的文件，${failures.length} 个失败：${failedNames}`
        );
        return;
      }
      setNoticeMessage(
        options.enabled
          ? `${response.results.length} 个文件已保存`
          : `${response.results.length} 个文件已保存到我的文件，可随时预览或用于对话`
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "资料解析失败");
      throw error;
    } finally {
      setSourceImportBusy(false);
    }
  }

  async function importLibraryFiles(files: File[], folderId?: number | null, collectionId?: number | null) {
    await importSources(files, { enabled: false, folderId, collectionId });
  }

  /**
   * 从知识库直接导入文档并启用知识检索索引（enabled=true）。
   */
  async function importKnowledgeFiles(files: File[], collectionId?: number | null) {
    await importSources(files, { enabled: true, collectionId });
  }

  async function createPastedSource(
    title: string,
    content: string,
    privacyMode: "redacted" | "original",
    folderId?: number | null,
    collectionId?: number | null
  ) {
    const response = await fetchJson<{ source: LibrarySource }>("/library/sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content, privacy_mode: privacyMode, enabled: false })
    });
    try {
      if (folderId)
        await fetchJson(`/library/sources/${response.source.id}/organization`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ folder_id: folderId })
        });
      if (collectionId) await mutateCollectionSources(collectionId, [response.source.id], "add");
    } finally {
      await refreshLibrary();
    }
    setNoticeMessage("笔记已保存到我的文件，可随时预览或用于对话");
  }

  /**
   * 在知识库直接新建知识文本并立即建立索引（enabled=true）。
   */
  async function createKnowledgeText(
    title: string,
    content: string,
    privacyMode: "redacted" | "original",
    collectionId?: number | null
  ) {
    const response = await fetchJson<{ source: LibrarySource }>("/library/sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content, privacy_mode: privacyMode, enabled: true })
    });
    try {
      if (collectionId) await mutateCollectionSources(collectionId, [response.source.id], "add");
    } finally {
      await refreshLibrary();
    }
    setNoticeMessage("知识文本已加入知识库");
  }

  /**
   * 将对话附件显式保存到「我的文件」（不自动入库）。
   */
  async function saveAttachmentToFiles(
    attachmentId: string
  ): Promise<{ source: LibrarySourceDetail; reused: boolean }> {
    const result = await fetchJson<{ source: LibrarySourceDetail; reused: boolean }>(
      `/attachments/${encodeURIComponent(attachmentId)}/save-to-library`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false })
      }
    );
    await refreshLibrary();
    setNoticeMessage("已保存到我的文件");
    return result;
  }

  /**
   * 将对话附件显式加入知识库并触发索引（需含可读文字）。
   */
  async function addAttachmentToKnowledgeBase(
    attachmentId: string
  ): Promise<{ source: LibrarySourceDetail; reused: boolean }> {
    const result = await fetchJson<{ source: LibrarySourceDetail; reused: boolean }>(
      `/attachments/${encodeURIComponent(attachmentId)}/save-to-library`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true })
      }
    );
    await refreshLibrary();
    setNoticeMessage("已加入知识库");
    return result;
  }

  async function updateLibrarySource(
    sourceId: number,
    changes: Partial<Pick<LibrarySource, "title" | "privacy_mode" | "enabled">> & { content?: string }
  ) {
    await fetchJson(`/library/sources/${sourceId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes)
    });
    await refreshLibrary();
    if (changes.enabled === true) setNoticeMessage("已加入知识库");
    if (changes.enabled === false) setNoticeMessage("已移出知识库");
  }

  async function downloadLibrarySource(source: LibrarySourceDetail) {
    const blob = source.file_available
      ? await loadLibraryOriginal(source)
      : new Blob([source.content], { type: "text/plain;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = source.original_filename || `${source.title}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
  }

  async function loadLibraryOriginal(source: LibrarySourceDetail, signal?: AbortSignal) {
    const response = await fetchWithTimeout(`${apiBase}/library/sources/${source.id}/file`, {
      headers: sessionHeaders(apiBase, accessToken),
      signal
    });
    if (!response.ok) throw new Error("原文件读取失败，请重试");
    return response.blob();
  }

  /** 读取图片来源长边 480 像素的 WebP 缩略图，供文件网格使用，不下载原图。 */
  async function loadLibraryThumbnail(source: LibrarySource, signal?: AbortSignal) {
    const response = await fetchWithTimeout(`${apiBase}/library/sources/${source.id}/thumbnail`, {
      headers: sessionHeaders(apiBase, accessToken),
      signal
    });
    if (!response.ok) throw new Error("图片预览读取失败");
    return response.blob();
  }

  async function organizeLibrarySource(sourceId: number, changes: LibraryOrganization) {
    await fetchJson(`/library/sources/${sourceId}/organization`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes)
    });
    await refreshLibrary();
  }

  async function createLibraryFolder(name: string) {
    await fetchJson("/library/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    await refreshLibrary();
  }

  async function createLibraryCollection(name: string, sourceIds: number[] = []) {
    await fetchJson("/library/collections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, source_ids: sourceIds })
    });
    await refreshLibrary();
  }

  async function renameLibraryCollection(id: number, name: string) {
    await fetchJson(`/library/collections/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    await refreshLibrary();
  }

  async function deleteLibraryCollection(id: number) {
    await fetchJson(`/library/collections/${id}`, { method: "DELETE" });
    await refreshLibrary();
    setNoticeMessage("主题集合已删除，文档仍保留在我的文件中");
  }

  async function mutateCollectionSources(id: number, sourceIds: number[], action: "add" | "remove") {
    await fetchJson(`/library/collections/${id}/sources`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_ids: sourceIds, action })
    });
  }

  async function updateLibraryCollectionSources(id: number, sourceIds: number[], action: "add" | "remove") {
    await mutateCollectionSources(id, sourceIds, action);
    await refreshLibrary();
    setNoticeMessage(action === "add" ? "文档已加入知识主题" : "文档已移出知识主题，原文件仍保留");
  }

  async function searchLibrarySources(query: string, signal: AbortSignal) {
    return fetchJson<LibrarySource[]>(`/library/sources?q=${encodeURIComponent(query)}`, { signal });
  }

  async function deleteLibrarySource(sourceId: number) {
    await fetchJson(`/library/sources/${sourceId}`, { method: "DELETE" });
    await refreshLibrary();
    setNoticeMessage("来源及本地原文件已删除");
  }

  return {
    libraryEditor,
    librarySources,
    libraryFolders,
    libraryCollections,
    createLibraryCollection,
    renameLibraryCollection,
    deleteLibraryCollection,
    updateLibraryCollectionSources,
    loadLibraryOriginal,
    loadLibraryThumbnail,
    organizeLibrarySource,
    createLibraryFolder,
    searchLibrarySources,
    confirmedKnowledge,
    confirmedKnowledgeCount,
    sourceCount,
    pendingKnowledge,
    libraryLoaded,
    libraryBusy,
    sourceImportBusy,
    enhancedDocumentParse,
    setLibraryEditor,
    setEnhancedDocumentParse,
    refreshLibrary,
    reviewFact,
    createKnowledgeItem,
    editKnowledgeItem,
    retractKnowledgeItem,
    mergeKnowledgeItems,
    searchKnowledgeBase,
    saveLibraryMetadata,
    importLibraryFiles,
    importKnowledgeFiles,
    createPastedSource,
    createKnowledgeText,
    saveAttachmentToFiles,
    addAttachmentToKnowledgeBase,
    updateLibrarySource,
    downloadLibrarySource,
    deleteLibrarySource
  };
}
