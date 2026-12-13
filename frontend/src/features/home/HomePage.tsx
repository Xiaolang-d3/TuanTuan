import { Feedback } from "../../components/ui/Feedback";
import { usePageState } from "../../app/pageMemory";
import { readStorageItem } from "../../storage";
import { lazy, Suspense, useContext, useEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { Bookmark, ChevronDown, ChevronRight, Github, Layers, LayoutGrid, LayoutList, List, Package, RefreshCw, Search, SlidersHorizontal, Sparkles, Star, TriangleAlert, Wrench, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { FetchJson, HomeArticle, HomeReadableItem } from "./types";
import { useHomeFeed } from "./useHomeFeed";
import { useHomeWorkspace } from "./useHomeWorkspace";
import { ArticleCard, ReleaseRow, RepositoryRow, articleReadable, repositoryReadable, releaseReadable, formatPublished, type OnFeedMenuAction } from "./HomeFeedCards";
import { HomeBookmarksDialog, HomeInterestDialog, HomeLibraryDialog } from "./HomeFeedOverlays";
import { HomeDigestCard } from "./HomeDigestCard";
import { HomeCurationCard } from "./HomeCurationCard";
import { HomeWorkspaceBar } from "./HomeWorkspaceBar";
import { HomeProductUpdates } from "./HomeProductUpdates";
import { HomeInfoTabs, type HomeInfoTabDef } from "./HomeInfoTabs";
import { HomeNewsSummary } from "./HomeNewsSummary";

const HomeModelBenchmarks = lazy(() => import("./HomeModelBenchmarks").then((module) => ({
  default: module.HomeModelBenchmarks,
})));

type HomePageProps = {
  fetchJson: FetchJson;
  /** 当前页面是否处于激活状态，非激活时暂停 1 秒时钟定时器。 */
  active?: boolean;
  accountName: string;
  accountKey: string;
  onAnalyze: (item: HomeReadableItem) => Promise<void>;
  onLibraryChanged: () => Promise<void>;
  onOpenTask: (jobId: string) => void;
  onOpenTaskCenter: () => void;
  onOpenLibrarySource: (id: number) => void;
  onOpenSkill?: (skillId: string) => void;
  weixinLive?: { connected: boolean; unread_count: number } | null;
  creationEntry?: (workspace: ReactNode) => ReactNode;
};

function greetingPrefix(date: Date) { return date.getHours() < 12 ? "早上好" : date.getHours() < 18 ? "下午好" : "晚上好"; }
function readDisplayPreference(key: string, fallback: string) { try { return readStorageItem(key) || fallback; } catch { return fallback; } }
function saveDisplayPreference(key: string, value: string) { try { window.localStorage.setItem(key, value); } catch { /* Display remains usable when storage is unavailable. */ } }
const NEWS_FILTERS = [["all", "全部"], ["release", "新模型"], ["evaluation", "能力评测"], ["pricing", "价格与成本"]];
const REPO_FILTERS = [["all", "全部"], ["agent", "Agent"], ["mcp", "MCP"], ["rag", "RAG"], ["eval", "评测"], ["tools", "工具"]];
const PRACTICE_FILTERS = [["all", "全部"], ["tool", "工具调用"], ["memory", "上下文与记忆"], ["rag", "RAG"], ["eval", "评测"], ["obs", "可观测性"], ["deploy", "部署"], ["cost", "延迟与成本"]];
const RELEASE_FILTERS = [["all", "全部"], ["breaking", "破坏性变更"], ["migrate", "需迁移 / 有弃用"], ["review", "查看更新说明"]];

function Chips({ options, value, onChange, label, className = "" }: { options: string[][]; value: string; onChange: (value: string) => void; label: string; className?: string }) {
  return <div className={`home-chips ${className}`} role="group" aria-label={label}>{options.map(([key, title]) => <button className={`home-chip${key === value ? " on" : ""}`} type="button" key={key} aria-pressed={key === value} onClick={() => onChange(key)}>{title}</button>)}</div>;
}
function ModuleTitle({ id, title, icon: Icon, count }: { id: string; title: string; icon: LucideIcon; count?: string }) {
  return <h2 className="home-module-title" id={id}><span className="home-module-icon"><Icon size={15} /></span>{title}{count && <span className="home-count">{count}</span>}</h2>;
}
function ModuleEmpty({ title, text, onReset, onSettings, onRefresh }: { title: string; text: string; onReset?: () => void; onSettings?: MouseEventHandler<HTMLButtonElement>; onRefresh?: () => void }) {
  return <div className="home-empty"><span className="home-empty-icon"><LayoutList size={24} /></span><h3>{title}</h3><p>{text}</p><div className="home-empty-actions">{onReset && <button className="home-btn" type="button" onClick={onReset}>清除筛选</button>}{onSettings && <button className="home-btn home-btn-primary" type="button" onClick={onSettings}>兴趣设置</button>}{onRefresh && <button className="home-btn" type="button" onClick={onRefresh}>重新刷新</button>}</div></div>;
}
function ModuleSkeleton({ variant = "cards" }: { variant?: "cards" | "rows" }) {
  return <div className={`home-skeleton-list home-skeleton-list--${variant}`} role="status" aria-label="资讯加载中">{Array.from({ length: variant === "rows" ? 5 : 3 }, (_, index) => <div className="home-skeleton-card" key={index}><div className="home-skeleton home-skeleton-tag" /><div className="home-skeleton home-skeleton-title" /><div className="home-skeleton home-skeleton-line" /><div className="home-skeleton home-skeleton-line short" /></div>)}</div>;
}

function publishedTime(article: HomeArticle) {
  const time = article.published_at ? Date.parse(article.published_at) : NaN;
  return Number.isFinite(time) ? time : -Infinity;
}

function matchesSearchQuery(needle: string, fields: Array<string | null | undefined>) {
  if (!needle) return true;
  return fields.some((field) => Boolean(field && field.toLowerCase().includes(needle)));
}

export function HomePage({ fetchJson, active = true, accountName, accountKey, onAnalyze, onLibraryChanged, onOpenTask, onOpenTaskCenter, onOpenLibrarySource, onOpenSkill, weixinLive, creationEntry }: HomePageProps) {
  const { feed, loading, error, refreshing, notice, setNotice, refresh, savePreferences, setItemState, generateDigest, regenerateCuration } = useHomeFeed(fetchJson, active);
  const { workspace, loading: workspaceLoading, error: workspaceError, refresh: refreshWorkspace } = useHomeWorkspace(fetchJson, active);
  const [now, setNow] = useState(() => new Date());
  const minuteRef = useRef(Math.floor(now.getTime() / 60_000));
  const [mode, setMode] = useState<"info" | "compact">(() => readDisplayPreference(`tuantuan-home-mode:${accountKey}`, creationEntry ? "compact" : "info") === "compact" ? "compact" : "info");
  const [productUpdatesOpen, setProductUpdatesOpen] = useState(false);
  const [newsFilter, setNewsFilter] = usePageState("home.newsFilter", "all");
  const [newsPublisher, setNewsPublisher] = usePageState("home.newsPublisher", "all");
  const [repoFilter, setRepoFilter] = usePageState("home.repoFilter", "all");
  const [practiceFilter, setPracticeFilter] = usePageState("home.practiceFilter", "all");
  const [releaseFilter, setReleaseFilter] = usePageState("home.releaseFilter", "all");
  const [feedQuery, setFeedQuery] = usePageState("home.feedQuery", "");
  const [period, setPeriod] = usePageState<"day" | "week">("home.period", "day");
  const [expandedNews, setExpandedNews] = usePageState("home.expandedNews", false);
  const [expandedRepos, setExpandedRepos] = usePageState("home.expandedRepos", false);
  const [expandedPractices, setExpandedPractices] = usePageState("home.expandedPractices", false);
  const [interestTrigger, setInterestTrigger] = useState<HTMLButtonElement | null>(null);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [librarySave, setLibrarySave] = useState<{ item: HomeReadableItem; trigger: HTMLButtonElement | null } | null>(null);
  const [busyItems, setBusyItems] = useState<Set<string>>(() => new Set());
  const feedback = useContext(Feedback);
  useEffect(() => () => { feedback?.close("home-hidden"); }, [feedback]);
  const [undoItem, setUndoItem] = useState<string | null>(null);
  const bookmarksButton = useRef<HTMLButtonElement>(null);
  const interestButton = useRef<HTMLButtonElement>(null);
  const bookmarksHandingOff = useRef(false);
  const compact = mode === "compact";
  const hasCreationEntry = Boolean(creationEntry);

  const openInterest: MouseEventHandler<HTMLButtonElement> = (event) => setInterestTrigger(event.currentTarget);

  function changeMode(nextMode: typeof mode) {
    setMode(nextMode);
    saveDisplayPreference(`tuantuan-home-mode:${accountKey}`, nextMode);
  }

  useEffect(() => {
    const updateTime = () => {
      const next = new Date();
      const nextMinute = Math.floor(next.getTime() / 60_000);
      if (nextMinute === minuteRef.current) return;
      minuteRef.current = nextMinute;
      setNow(next);
    };
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const syncTimer = () => {
      if (!active || document.hidden) {
        stopTimer();
        return;
      }
      updateTime();
      // 创建入口模式下不展示时钟，按分钟调度即可；常规模式下同一分钟内跳过 state 更新以避免整页每秒重渲染。
      if (timer === null) timer = window.setInterval(updateTime, hasCreationEntry ? 60_000 : 1_000);
    };
    syncTimer();
    window.addEventListener("focus", syncTimer);
    document.addEventListener("visibilitychange", syncTimer);
    return () => {
      stopTimer();
      window.removeEventListener("focus", syncTimer);
      document.removeEventListener("visibilitychange", syncTimer);
    };
  }, [active, hasCreationEntry]);
  useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => { setNotice(null); setUndoItem(null); }, 7000); return () => window.clearTimeout(timer); }, [notice, setNotice]);

  function normalizedTag(value: string) { return ({ "评测": "eval", "开发工具": "tools" }[value] || value).toLowerCase(); }
  function matchesPreferences(tags: string[]) { return !feed?.preferences.topics.length || tags.some((tag) => feed.preferences.topics.some((topic) => normalizedTag(topic) === normalizedTag(tag))); }
  const needle = feedQuery.trim().toLowerCase();
  const bookmarks = (feed?.bookmarks || []).filter((bookmark) => feed?.item_states[bookmark.item.id]?.bookmarked !== false).map((bookmark) => bookmark.kind === "github" ? repositoryReadable(bookmark.item) : bookmark.kind === "stack" ? releaseReadable(bookmark.item) : articleReadable(bookmark.item));
  const modelNews = feed?.model_news ?? feed?.news ?? [];
  const hiddenItemsMap = new Map<string, HomeReadableItem>();
  if (feed) {
    const candidates: HomeReadableItem[] = [
      ...modelNews.map(articleReadable),
      ...(feed.news || []).map(articleReadable),
      ...(feed.practices || []).map(articleReadable),
      ...(feed.repositories.day || []).map(repositoryReadable),
      ...(feed.repositories.week || []).map(repositoryReadable),
      ...(feed.updates || []).map(releaseReadable),
    ];
    for (const candidate of candidates) {
      if (feed.item_states[candidate.id]?.hidden && !hiddenItemsMap.has(candidate.id)) {
        hiddenItemsMap.set(candidate.id, candidate);
      }
    }
  }
  const hiddenItems = Array.from(hiddenItemsMap.values());

  const newsPublishers = Array.from(new Set([
    ...(feed?.sources || []).filter(source => source.kind === "news").map(source => source.publisher).filter((publisher): publisher is string => Boolean(publisher)),
    ...modelNews.map(item => item.source)
  ]));
  const eligibleNews = modelNews.filter((item) => matchesPreferences(item.tags) && !feed?.item_states[item.id]?.hidden);
  const summaryNews = hasCreationEntry ? [...eligibleNews].sort((a, b) => publishedTime(b) - publishedTime(a) || 0).slice(0, 3) : [];
  const news = eligibleNews.filter((item) =>
    (newsFilter === "all" || item.category === newsFilter)
    && (newsPublisher === "all" || item.source === newsPublisher)
    && matchesSearchQuery(needle, [item.title, item.summary, item.source, ...item.tags])
  );
  const practices = (feed?.practices || []).filter((item) =>
    matchesPreferences(item.tags)
    && !feed?.item_states[item.id]?.hidden
    && (practiceFilter === "all" || item.category === practiceFilter)
    && matchesSearchQuery(needle, [item.title, item.summary, item.source, ...item.tags])
  );
  const repositories = (feed?.repositories[period] || []).filter((item) =>
    matchesPreferences(item.tags)
    && !feed?.item_states[item.id]?.hidden
    && (repoFilter === "all" || item.tags.some((tag) => normalizedTag(tag) === repoFilter))
    && matchesSearchQuery(needle, [item.owner, item.name, `${item.owner}/${item.name}`, item.description, item.language, ...item.tags])
  );
  const updates = (feed?.updates || []).filter((item) =>
    !feed?.item_states[item.id]?.hidden
    && (releaseFilter === "all" || item.compatibility === releaseFilter)
    && matchesSearchQuery(needle, [item.name, item.repo, item.version, ...item.changes])
  );
  const newCount = eligibleNews.filter((item) => { const age = now.getTime() - publishedTime(item); return age >= 0 && age < 86_400_000; }).length;
  const failedSources = (feed?.sources || []).filter((source) => source.status === "error");
  const newsLimit = compact ? 12 : 8;
  const visibleNews = expandedNews ? news : news.slice(0, newsLimit);
  const visiblePractices = expandedPractices ? practices : practices.slice(0, 6);
  const visibleRepos = expandedRepos ? repositories : repositories.slice(0, 7);

  async function changeState(id: string, patch: { bookmarked?: boolean; hidden?: boolean }) {
    if (busyItems.has(id)) return;
    setBusyItems((current) => new Set(current).add(id));
    try {
      await setItemState(id, patch);
      if (patch.hidden && feedback) {
        setNotice(null);
        feedback.add({ id: "home-hidden", title: "已隐藏这条信息", timeout: 7000,
          actionProps: { children: "撤销", onClick: () => {
            feedback.close("home-hidden");
            void changeState(id, { hidden: false });
          } } });
        return;
      }
      setUndoItem(patch.hidden ? id : null);
    }
    catch (cause) { setNotice(cause instanceof Error ? cause.message : "操作失败，请重试"); }
    finally { setBusyItems((current) => { const next = new Set(current); next.delete(id); return next; }); }
  }
  function triggerAnalyze(item: HomeReadableItem) {
    void onAnalyze(item).catch((cause) => setNotice(cause instanceof Error ? cause.message : "生成分析草稿失败，请重试"));
  }
  function summarizeTodayNews() {
    const top = eligibleNews.slice(0, 6);
    if (!top.length) return;
    const lines = top.map((article, index) => `${index + 1}. [${article.source}] ${article.title}${article.summary ? `：${article.summary}` : ""}`);
    triggerAnalyze({
      id: `today-news-summary:${top[0].id}`,
      kind: "article",
      title: `今日 AI 模型动态汇总（${top.length} 条）`,
      summary: `${lines.join("\n")}\n\n请帮我提炼今日核心技术与产品趋势、值得关注的模型或价格变化，以及对研发与选型的实际影响。`,
      url: top[0].url || "",
      source: "今日资讯汇总",
      published_at: top[0].published_at || feed?.last_synced_at || null,
    });
  }
  function analyzeBookmarks(items: HomeReadableItem[]) {
    const picked = items.slice(0, 8);
    if (!picked.length) return;
    setBookmarksOpen(false);
    const lines = picked.map((item, index) => `${index + 1}. [${item.source}] ${item.title}${item.summary ? `：${item.summary}` : ""}`);
    triggerAnalyze({
      id: `bookmarks-summary:${picked[0].id}`,
      kind: "article",
      title: `收藏内容汇总分析（${picked.length} 条）`,
      summary: `${lines.join("\n")}\n\n请帮我归纳这些收藏内容的共性主题、核心观点、可执行建议与延伸思考。`,
      url: picked[0].url || "",
      source: "我的收藏汇总",
      published_at: picked[0].published_at,
    });
  }
  function openSaveDialog(item: HomeReadableItem, trigger: HTMLButtonElement | null) {
    bookmarksHandingOff.current = bookmarksOpen;
    setBookmarksOpen(false);
    setLibrarySave({ item, trigger: bookmarksOpen ? bookmarksButton.current : trigger });
  }
  const onFeedMenuAction: OnFeedMenuAction = (action, item, trigger) => {
    switch (action) {
      case "save":
        // The Save dialog replaces Favorites. Return to its stable page trigger on close.
        openSaveDialog(item, trigger);
        break;
      case "analyze":
        triggerAnalyze(item);
        break;
      case "hide":
        void changeState(item.id, { hidden: true });
        break;
      case "copy":
        if (!navigator.clipboard?.writeText) { setNotice("当前环境无法复制，请直接打开原文链接"); break; }
        void navigator.clipboard.writeText(item.url).then(() => setNotice("已复制原文链接")).catch(() => setNotice("复制失败，请直接打开原文链接"));
        break;
    }
  };
  function cardActions(id: string) {
    return { bookmarked: Boolean(feed?.item_states[id]?.bookmarked), busy: busyItems.has(id), onBookmark: () => { void changeState(id, { bookmarked: !feed?.item_states[id]?.bookmarked }); }, onMenuAction: onFeedMenuAction };
  }
  function renderArticles(items: HomeArticle[], practice = false) {
    return items.map((article, index) => <ArticleCard key={`${article.id}:${article.image_url || ""}`} article={article} variant={practice ? "art" : index === 0 ? "feat" : "sm"} now={now} {...cardActions(article.id)} />);
  }
  function moduleLoading(kind: string, itemCount: number) { return (!feed && loading) || (itemCount === 0 && Boolean(feed?.sources.some((source) => source.kind === kind && source.status === "loading"))); }
  const syncDate = feed?.last_synced_at ? new Date(feed.last_synced_at) : null;
  const syncTime = syncDate && Number.isFinite(syncDate.getTime()) ? syncDate.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "尚未同步";

  const summaryBrief = (() => {
    if (!hasCreationEntry || !feed) return null;
    if (feed.digest?.overview) {
      return {
        label: "今日 AI 日报",
        text: feed.digest.overview,
        onAnalyze: () => triggerAnalyze({
          id: `digest:${feed.digest.date || "today"}`,
          kind: "article",
          title: `今日 AI 日报${feed.digest.date ? `（${feed.digest.date}）` : ""}`,
          summary: [
            feed.digest.overview,
            ...feed.digest.sections.map((section) => `${section.label}：${section.points.map((point) => point.text).join("；")}`),
          ].filter(Boolean).join("\n\n"),
          url: "",
          source: feed.digest.model_name ? `AI 日报 · ${feed.digest.model_name}` : "AI 日报",
          published_at: feed.digest.generated_at,
        }),
      };
    }
    const topPick = feed.curation?.status === "ready" ? feed.curation.items[0] : undefined;
    if (topPick) {
      return {
        label: "今日值得看",
        text: `${topPick.title}${topPick.why_it_matters ? ` — ${topPick.why_it_matters}` : ""}`,
        onAnalyze: () => triggerAnalyze({
          id: topPick.id,
          kind: "article",
          title: topPick.title,
          summary: [topPick.summary, topPick.why_it_matters ? `为什么值得看：${topPick.why_it_matters}` : ""].filter(Boolean).join("\n"),
          url: topPick.url,
          source: topPick.source,
          published_at: topPick.published_at || null,
        }),
      };
    }
    return null;
  })();

  const newsFilterActive = newsFilter !== "all" || newsPublisher !== "all" || Boolean(needle);
  const repoFilterActive = repoFilter !== "all" || Boolean(needle);
  const practiceFilterActive = practiceFilter !== "all" || Boolean(needle);
  const releaseFilterActive = releaseFilter !== "all" || Boolean(needle);

  const infoTabs: HomeInfoTabDef[] = needle ? [
    { id: "ai", title: "AI 动态", count: `${news.length} 条匹配` },
    { id: "trending", title: "技术热榜", count: `${repositories.length + practices.length} 条匹配` },
    { id: "stack", title: "我的技术栈", count: `${updates.length} 条匹配` }
  ] : [
    { id: "ai", title: "AI 动态", count: newCount ? `${newCount} 条新` : undefined },
    { id: "trending", title: "技术热榜" },
    { id: "stack", title: "我的技术栈" }
  ];
  const infoPanels: Record<HomeInfoTabDef["id"], ReactNode> = {
    ai: <div className="home-tabpanel-stack">
      <Suspense fallback={<ModuleSkeleton />}>
        <HomeModelBenchmarks data={feed?.model_benchmarks} onAnalyze={triggerAnalyze} />
      </Suspense>
      <div className="home-model-news">
        <section className="home-module" aria-labelledby="home-news-title"><div className="home-module-head"><ModuleTitle id="home-news-title" title="模型动态" icon={Sparkles} count={newCount ? `${newCount} 条新` : undefined} /><label className="home-source-filter"><span>来源</span><select aria-label="资讯来源" value={newsPublisher} onChange={event => { setNewsPublisher(event.target.value); setExpandedNews(false); }}><option value="all">全部来源</option>{newsPublishers.map(publisher => <option key={publisher} value={publisher}>{publisher}</option>)}</select></label><Chips options={NEWS_FILTERS} value={newsFilter} onChange={(value) => { setNewsFilter(value); setExpandedNews(false); }} label="动态分类" /></div>{moduleLoading("news", feed?.news.length || 0) ? <ModuleSkeleton /> : visibleNews.length ? <div className="home-feed">{renderArticles(visibleNews)}</div> : <ModuleEmpty title={!newsFilterActive ? "暂时没有动态" : "没有符合筛选条件的动态"} text={!newsFilterActive ? "只展示模型发布、能力评测和价格变化，不混入公司新闻。" : "换个分类、关键词或清除筛选查看全部内容。"} onReset={newsFilterActive ? () => { setNewsFilter("all"); setNewsPublisher("all"); setFeedQuery(""); } : undefined} onRefresh={!newsFilterActive ? () => { void refresh(); } : undefined} />}<div className="home-module-foot"><span>全市场公开资讯 · 按原始发布时间排序</span>{(news.length > newsLimit || expandedNews) && <button className="home-more-link" type="button" aria-expanded={expandedNews} onClick={() => setExpandedNews(!expandedNews)}>{expandedNews ? "收起动态" : "查看全部动态"}<ChevronRight size={14} /></button>}</div></section>
      </div>
      <HomeCurationCard curation={feed?.curation} loading={loading} now={now} onRegenerate={() => { void regenerateCuration().catch((cause) => setNotice(cause instanceof Error ? cause.message : "资讯筛选失败，请重试")); }} onOpenInterest={openInterest} onAnalyze={triggerAnalyze} onSaveToLibrary={openSaveDialog} />
      <HomeDigestCard digest={feed?.digest} loading={loading} now={now} onRegenerate={() => { void generateDigest().catch((cause) => setNotice(cause instanceof Error ? cause.message : "日报生成失败，请重试")); }} onOpenInterest={openInterest} onAnalyze={triggerAnalyze} />
    </div>,
    trending: <div className="home-tabpanel-stack">
      <section className="home-module" aria-labelledby="home-github-title"><div className="home-module-head"><ModuleTitle id="home-github-title" title="GitHub 热榜" icon={Star} /><div className="home-segment" role="group" aria-label="榜单周期">{(["day", "week"] as const).map((value) => <button key={value} type="button" className={period === value ? "on" : ""} aria-pressed={period === value} onClick={() => { setPeriod(value); setExpandedRepos(false); }}>{value === "day" ? "日榜" : "周榜"}</button>)}</div></div><Chips options={REPO_FILTERS} value={repoFilter} onChange={(value) => { setRepoFilter(value); setExpandedRepos(false); }} label="项目分类" className="home-repo-chips" />{moduleLoading("github", (feed?.repositories[period] || []).length) ? <ModuleSkeleton variant="rows" /> : visibleRepos.length ? <div className="home-repositories">{visibleRepos.map((repository) => <RepositoryRow key={repository.id} repository={repository} period={period} {...cardActions(repository.id)} />)}</div> : <ModuleEmpty title={!repoFilterActive ? "榜单暂未获取" : "没有符合筛选条件的项目"} text={!repoFilterActive ? "GitHub Trending 同步成功后显示真实榜单。" : "榜单保留原始排名，可清除筛选查看更多项目。"} onReset={repoFilterActive ? () => { setRepoFilter("all"); setFeedQuery(""); } : undefined} onRefresh={!repoFilterActive ? () => { void refresh(); } : undefined} />}<div className="home-module-foot"><span>GitHub Trending · 保留原榜单排名</span>{(repositories.length > 7 || expandedRepos) ? <button className="home-more-link" type="button" aria-expanded={expandedRepos} onClick={() => setExpandedRepos(!expandedRepos)}>{expandedRepos ? "收起榜单" : "完整榜单"}<ChevronRight size={14} /></button> : <a className="home-more-link" href={`https://github.com/trending?since=${period === "day" ? "daily" : "weekly"}`} target="_blank" rel="noreferrer">原始榜单<ChevronRight size={14} /></a>}</div></section>
      <section className="home-module" aria-labelledby="home-practice-title"><div className="home-module-head"><ModuleTitle id="home-practice-title" title="工程实践精选" icon={Wrench} /><Chips options={PRACTICE_FILTERS} value={practiceFilter} onChange={(value) => { setPracticeFilter(value); setExpandedPractices(false); }} label="实践分类" /></div>{moduleLoading("practice", feed?.practices.length || 0) ? <ModuleSkeleton /> : visiblePractices.length ? <div className="home-practice-grid">{renderArticles(visiblePractices, true)}</div> : <ModuleEmpty title={!practiceFilterActive ? "暂时没有工程实践" : "没有符合筛选条件的实践"} text={!practiceFilterActive ? "同步后会展示适合 AI 应用与 Agent 开发的官方实践文章。" : "换个分类、关键词或清除筛选查看全部内容。"} onReset={practiceFilterActive ? () => { setPracticeFilter("all"); setFeedQuery(""); } : undefined} />}{(practices.length > 6 || expandedPractices) && <div className="home-module-foot"><span>实践文章保留原始来源与日期</span><button className="home-more-link" type="button" aria-expanded={expandedPractices} onClick={() => setExpandedPractices(!expandedPractices)}>{expandedPractices ? "收起实践" : "查看全部实践"}<ChevronRight size={14} /></button></div>}</section>
    </div>,
    stack: <div className="home-tabpanel-stack">
      <section className="home-module" aria-labelledby="home-stack-title"><div className="home-module-head"><ModuleTitle id="home-stack-title" title="我的技术栈更新" icon={Layers} count={feed?.preferences.repositories.length ? `已关注 ${feed.preferences.repositories.length} 个` : undefined} />{Boolean(feed?.preferences.repositories.length) && <Chips options={RELEASE_FILTERS} value={releaseFilter} onChange={setReleaseFilter} label="更新类型" />}<button className="home-more-link" type="button" onClick={openInterest}>管理关注<ChevronRight size={14} /></button></div>{moduleLoading("stack", feed?.updates.length || 0) ? <ModuleSkeleton variant="rows" /> : !feed?.preferences.repositories.length ? <ModuleEmpty title="还没有关注技术栈" text="添加正在使用的公开 GitHub 仓库，集中阅读版本更新与兼容性说明。" onSettings={openInterest} /> : updates.length ? <div className="home-stack-updates">{updates.map((release) => <ReleaseRow key={release.id} release={release} now={now} {...cardActions(release.id)} />)}</div> : <ModuleEmpty title={!releaseFilterActive ? "暂时没有版本更新" : "没有符合筛选条件的更新"} text={!releaseFilterActive ? "同步后会展示你关注仓库的公开发布说明。" : "清除筛选查看全部版本说明。"} onReset={releaseFilterActive ? () => { setReleaseFilter("all"); setFeedQuery(""); } : undefined} />}</section>
    </div>
  };

  const modeSwitch = (
    <div className="home-segment home-mode-switch" role="group" aria-label="显示模式">
      <button type="button" aria-pressed={compact} onClick={() => changeMode("compact")}><List size={14} />简洁</button>
      <button type="button" aria-pressed={!compact} onClick={() => changeMode("info")}><LayoutGrid size={14} />信息</button>
    </div>
  );
  const feedActionTools = <>
    <span className="home-sync"><span className={`home-sync-dot${failedSources.length || !feed?.last_synced_at ? " stale" : ""}`} />最近同步 <b>{syncTime}</b></span>
    <button className={`home-icon-btn${refreshing ? " home-spin" : ""}`} type="button" disabled={refreshing} onClick={() => { void refresh(); }} aria-label="刷新资讯" title="刷新资讯"><RefreshCw size={16} /></button>
    <button ref={bookmarksButton} className="home-icon-btn" type="button" aria-label="查看收藏" title={bookmarks.length ? `查看收藏（${bookmarks.length}）` : "查看收藏"} onClick={() => { bookmarksHandingOff.current = false; setBookmarksOpen(true); }}><Bookmark size={16} />{bookmarks.length > 0 && <span className="home-icon-badge" aria-hidden="true">{bookmarks.length > 99 ? "99+" : bookmarks.length}</span>}</button>
    <button ref={interestButton} className="home-link-btn" type="button" onClick={openInterest}><SlidersHorizontal size={14} />兴趣设置</button>
  </>;
  const infoControls = <div className="home-head-tools">
    {!hasCreationEntry && <>
      {modeSwitch}
      <span className="home-vsep" />
    </>}
    {feedActionTools}
  </div>;
  const infoStatus = <>
    {(error || failedSources.length > 0) && <div className="home-banner" role="alert"><TriangleAlert size={16} /><span>{error || `${failedSources.map((source) => source.label).join("、")}暂时更新失败`}{feed && " · 已保留现有内容"}</span><button type="button" onClick={() => { void refresh(); }} disabled={refreshing}>重试</button></div>}
    {refreshing && <p className="home-refresh-status" role="status">正在同步公开资讯，已有内容可继续阅读。</p>}
  </>;
  const feedSearchBox = (
    <label className="home-feed-search">
      <Search size={14} aria-hidden="true" />
      <input
        type="search"
        aria-label="搜索资讯、热榜与实践"
        placeholder="搜索动态 / 热榜 / 技术栈"
        maxLength={80}
        value={feedQuery}
        onChange={(event) => { setFeedQuery(event.target.value); setExpandedNews(false); setExpandedRepos(false); setExpandedPractices(false); }}
      />
      {feedQuery && (
        <button type="button" aria-label="清空搜索" onClick={() => setFeedQuery("")}><X size={13} aria-hidden="true" /></button>
      )}
    </label>
  );
  const infoTabsSection = <HomeInfoTabs accountKey={accountKey} tabs={infoTabs} panels={infoPanels} toolbarExtra={feedSearchBox} />;
  const infoNotice = notice && <div className={hasCreationEntry ? "home-news-summary-notice" : "home-toast"} role="status"><span>{notice}</span>{undoItem && <button type="button" onClick={() => { void changeState(undoItem, { hidden: false }); }}>撤销</button>}<button type="button" aria-label="关闭提示" onClick={() => { setNotice(null); setUndoItem(null); }}><X size={14} /></button></div>;

  const pendingJobs = workspace?.jobs.pending_confirmations ?? [];
  const runningJobs = workspace?.jobs.running ?? [];
  const activeWeixin = weixinLive?.connected ? weixinLive : workspace?.weixin;
  const hasActionSignals = pendingJobs.length > 0 || runningJobs.length > 0 || Boolean(activeWeixin?.connected && activeWeixin.unread_count > 0);
  const creationContext = hasCreationEntry ? (
    <div className="home-creation-context" aria-label="工作台状态">
      <span className="home-creation-greeting">
        {greetingPrefix(now)}，{accountName.trim() || "欢迎回来"} · {now.toLocaleDateString("zh-CN", { month: "long", day: "numeric" })} {now.toLocaleDateString("zh-CN", { weekday: "long" })}
      </span>
      {hasActionSignals && (
        <div className="home-creation-signals">
          {pendingJobs.length > 0 && (
            <button
              type="button"
              className="home-signal-pill is-warning"
              onClick={() => (pendingJobs.length === 1 ? onOpenTask(pendingJobs[0].id) : onOpenTaskCenter())}
            >
              待确认 {pendingJobs.length} 项
            </button>
          )}
          {runningJobs.length > 0 && (
            <button type="button" className="home-signal-pill" onClick={onOpenTaskCenter}>
              进行中 {runningJobs.length} 项
            </button>
          )}
          {activeWeixin?.connected && activeWeixin.unread_count > 0 && (
            <a className="home-signal-pill" href="#/settings/channels">
              微信未读 {activeWeixin.unread_count}
            </a>
          )}
        </div>
      )}
    </div>
  ) : null;

  const workspaceSection = (
    <div className="home-overview">
      {hasCreationEntry && (
        <div className="home-overview-head">
          <h2 className="home-overview-title">继续工作</h2>
          <div className="home-overview-actions">
            <button
              className={`home-icon-btn${workspaceLoading ? " home-spin" : ""}`}
              type="button"
              disabled={workspaceLoading}
              aria-label="刷新工作区"
              title="刷新工作区"
              onClick={() => { void refreshWorkspace(); }}
            >
              <RefreshCw size={15} />
            </button>
            {modeSwitch}
          </div>
        </div>
      )}
      <HomeWorkspaceBar condensed={compact} workspace={workspace} loading={workspaceLoading} error={workspaceError} now={now} onRefresh={() => { void refreshWorkspace(); }} onOpenTask={onOpenTask} onOpenTaskCenter={onOpenTaskCenter} onOpenLibrarySource={onOpenLibrarySource} weixinLive={weixinLive} />
    </div>
  );

  const updatesSection = (
    <div className="home-updates-section">
      {compact && (workspace || workspaceLoading) && <button
        className="home-updates-toggle"
        type="button"
        aria-controls="home-product-updates"
        aria-expanded={productUpdatesOpen}
        onClick={() => setProductUpdatesOpen((open) => !open)}
      >
        <Package size={16} />
        团团动态
        <ChevronDown size={16} className={productUpdatesOpen ? "home-chevron-open" : undefined} />
      </button>}
      <div id="home-product-updates" hidden={compact && !productUpdatesOpen}>
        <HomeProductUpdates workspace={workspace} loading={workspaceLoading} onOpenSkill={onOpenSkill} />
      </div>
    </div>
  );

  const newsFootnote = <footer className="home-footnote"><span><Github size={14} />公开信息源 · 标题、摘要与原文链接均可核对</span><span>{feed?.last_synced_at ? `同步于 ${formatPublished(feed.last_synced_at, now)}` : "同步完成后显示更新时间"}</span></footer>;

  return <section className={hasCreationEntry ? "home-page home-page--creation" : "home-page"} aria-label={hasCreationEntry ? "团团首页" : "开发者首页"} data-mode={mode}>
    {!hasCreationEntry && <header className="home-head">
      <div className="home-hello">
        <div className="home-eyebrow"><span>{now.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric", weekday: "long" })}</span><span>·</span><time className="home-time" aria-label="当前时间" dateTime={now.toISOString()}>{now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}</time></div>
        <h1 className="home-welcome">{greetingPrefix(now)}，{accountName.trim() || "欢迎回来"}</h1>
      </div>
      {infoControls}
    </header>}
    {creationEntry ? <>
      {creationContext}
      {creationEntry(workspaceSection)}
      <HomeNewsSummary
        articles={summaryNews}
        loading={moduleLoading("news", eligibleNews.length)}
        unavailable={Boolean(error) && !feed}
        now={now}
        controls={infoControls}
        status={<>{infoStatus}{infoNotice}</>}
        brief={summaryBrief}
        onSummarizeToday={summarizeTodayNews}
        footnote={newsFootnote}
        cardActions={cardActions}
      >
        {infoTabsSection}
      </HomeNewsSummary>
      {updatesSection}
    </> : <>
      {infoStatus}
      <div className="home-overview">
        <HomeWorkspaceBar workspace={workspace} loading={workspaceLoading} error={workspaceError} now={now} onRefresh={() => { void refreshWorkspace(); }} onOpenTask={onOpenTask} onOpenTaskCenter={onOpenTaskCenter} onOpenLibrarySource={onOpenLibrarySource} weixinLive={weixinLive} />
        {updatesSection}
      </div>
      {infoTabsSection}
      {newsFootnote}
    </>}
    {bookmarksOpen && <HomeBookmarksDialog items={bookmarks} hiddenItems={hiddenItems} busyItems={busyItems} onBookmark={(id) => { void changeState(id, { bookmarked: false }); }} onRestoreHidden={(id) => { void changeState(id, { hidden: false }); }} onAnalyzeAll={analyzeBookmarks} onMenuAction={onFeedMenuAction} mode={mode} onClose={() => setBookmarksOpen(false)} returnFocus={() => !bookmarksHandingOff.current && (bookmarksButton.current ?? false)} />}
    {interestTrigger && <HomeInterestDialog fetchJson={fetchJson} preferences={feed?.preferences || { topics: ["AI", "Agent", "MCP", "RAG", "评测", "开发工具"], repositories: [], digest_profile_id: "" }} savePreferences={savePreferences} onClose={() => setInterestTrigger(null)} returnFocus={() => interestTrigger.isConnected ? interestTrigger : (interestButton.current ?? false)} />}
    {librarySave && <HomeLibraryDialog item={librarySave.item} fetchJson={fetchJson} onLibraryChanged={onLibraryChanged} onClose={() => setLibrarySave(null)} onSaved={(message) => setNotice(message)} returnFocus={() => librarySave.trigger?.isConnected ? librarySave.trigger : (bookmarksButton.current ?? false)} />}
    {!hasCreationEntry && infoNotice}
  </section>;
}
