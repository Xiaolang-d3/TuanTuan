import { ChevronRight, Library, ListChecks, MessageCircle, TriangleAlert } from "lucide-react";
import { formatPublished } from "./HomeFeedCards";
import type { HomeJobBrief, HomeLibraryRecentItem, HomeWorkspaceResponse } from "./types";

const LIBRARY_KIND_LABELS: Record<string, string> = {
  source: "网页资料",
  url: "网页资料",
  note: "笔记",
  chat: "对话摘要",
  upload: "上传文件",
  file: "文件",
};

const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  running: "进行中",
  queued: "排队中",
  waiting_user: "待确认",
  pending: "待确认",
  uncertain: "待确认",
  done: "已完成",
  succeeded: "已完成",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
  archived: "已归档",
};

function statusLabel(status: string) {
  return STATUS_LABELS[status] || status;
}

type HomeWorkspaceBarProps = {
  condensed?: boolean;
  workspace: HomeWorkspaceResponse | null;
  loading: boolean;
  error: string | null;
  now: Date;
  onRefresh: () => void;
  onOpenTask: (jobId: string) => void;
  onOpenTaskCenter: () => void;
  onOpenLibrarySource: (id: number) => void;
  weixinLive?: { connected: boolean; unread_count: number } | null;
};

function WorkspaceSkeleton() {
  return <div className="home-workspace-grid" role="status" aria-label="工作区加载中">{Array.from({ length: 3 }, (_, index) => <div className="home-workspace-card home-skeleton-card" key={index}><div className="home-skeleton home-skeleton-title" /><div className="home-skeleton home-skeleton-line" /><div className="home-skeleton home-skeleton-line short" /></div>)}</div>;
}

function JobRow({ job, now, onOpen, hideStatusWhen }: { job: HomeJobBrief; now: Date; onOpen: (id: string) => void; hideStatusWhen?: string }) {
  const label = job.status ? statusLabel(job.status) : "";
  return <li><button className="home-workspace-row" type="button" title={job.display_title} onClick={() => onOpen(job.id)}><span className="home-workspace-row-title">{job.display_title}</span>{label && label !== hideStatusWhen && <span className="home-workspace-chip">{label}</span>}<time dateTime={job.created_at || undefined}>{job.created_at ? formatPublished(job.created_at, now) : ""}</time></button></li>;
}

function LibraryRow({ item, now, onOpen }: { item: HomeLibraryRecentItem; now: Date; onOpen: (id: number) => void }) {
  return <li><button className="home-workspace-row" type="button" title={item.title} onClick={() => onOpen(item.id)}><span className="home-workspace-row-title">{item.title}</span>{item.kind && <span className="home-workspace-chip">{LIBRARY_KIND_LABELS[item.kind] || item.kind}</span>}<time dateTime={item.created_at || undefined}>{item.created_at ? formatPublished(item.created_at, now) : ""}</time></button></li>;
}

/** 简洁首页展示最近会话与快捷入口，信息模式保留完整工作区。 */
export function HomeWorkspaceBar({ condensed, workspace, loading, error, now, onRefresh, onOpenTask, onOpenTaskCenter, onOpenLibrarySource, weixinLive }: HomeWorkspaceBarProps) {
  if (loading && !workspace) return <WorkspaceSkeleton />;
  if (!workspace) {
    return <div className="home-workspace-error" role="alert"><TriangleAlert size={16} /><span>{error || "工作区信息请求失败，请重试"}</span><button className="home-btn" type="button" onClick={onRefresh}>重试</button></div>;
  }
  const weixin = weixinLive?.connected ? weixinLive : workspace.weixin;
  const conversations = workspace.conversations.items.slice(0, 3);
  const running = workspace.jobs.running.slice(0, 5);
  const pending = workspace.jobs.pending_confirmations.slice(0, 5);
  const libraryItems = workspace.library_recent.items.slice(0, 3);
  const hasJobs = running.length > 0 || pending.length > 0;

  if (condensed) {
    const latest = libraryItems[0];
    const { running, pending_confirmations: confirmations } = workspace.jobs;
    return <div className="home-resume">
      <div className="home-resume-chats">
        {workspace.conversations.error ? <p role="alert">{workspace.conversations.error}</p> : conversations.slice(0, 2).map(item => (
          <a key={item.id} href={`#/chat/${item.id}`} title={item.title}>
            <MessageCircle size={17} aria-hidden="true" /><span>{item.title}</span>
            {item.last_message_at && <time dateTime={item.last_message_at}>{formatPublished(item.last_message_at, now)}</time>}
          </a>
        ))}
        {!workspace.conversations.error && !conversations.length && <a href="#/chat"><MessageCircle size={17} />开始一个新会话</a>}
      </div>
      <div className="home-resume-links">
        <button type="button" onClick={onOpenTaskCenter}>
          <ListChecks size={17} />任务中心
          <small>{confirmations.length ? `${confirmations.length} 项待确认` : running.length ? `${running.length} 项进行中` : "暂无任务"}</small>
          <ChevronRight size={14} />
        </button>
        {latest && !workspace.library_recent.error ? (
          <button type="button" title={latest.title} onClick={() => onOpenLibrarySource(latest.id)}>
            <Library size={17} />资料库<small>{latest.title}</small><ChevronRight size={14} />
          </button>
        ) : <a href="#/files"><Library size={17} />资料库<small>{workspace.library_recent.error || "打开资料库"}</small><ChevronRight size={14} /></a>}
      </div>
    </div>;
  }

  return <div className="home-workspace-wrap" data-weixin={weixin.connected ? "connected" : "disconnected"}>
    <div className="home-workspace-grid">
      <section className="home-workspace-card" aria-labelledby="home-ws-conversations-title">
        <div className="home-workspace-head">
          <h2 className="home-workspace-title" id="home-ws-conversations-title"><span className="home-module-icon"><MessageCircle size={15} /></span>最近会话</h2>
          {conversations.length > 0 && <a className="home-more-link" href="#/chat">查看全部</a>}
        </div>
        {workspace.conversations.error ? <p className="home-workspace-block-error"><TriangleAlert size={14} />{workspace.conversations.error}</p> : conversations.length === 0 ? <div className="home-workspace-empty"><p>还没有会话记录，从一个问题或一句“你好”开始。</p><a className="home-btn home-btn-primary" href="#/chat">开始一个新会话</a></div> : <ul className="home-workspace-list">{conversations.map((item) => <li key={item.id}><a className="home-workspace-row" href={`#/chat/${item.id}`} title={item.summary ? `${item.title} — ${item.summary}` : item.title}><span className="home-workspace-row-title">{item.title}</span>{typeof item.message_count === "number" && item.message_count > 0 && <span className="home-workspace-msg-count">{item.message_count} 条</span>}{item.task_status && <span className="home-workspace-chip">{statusLabel(item.task_status)}</span>}<time dateTime={item.last_message_at || undefined}>{item.last_message_at ? formatPublished(item.last_message_at, now) : ""}</time></a></li>)}</ul>}
      </section>
      <section className="home-workspace-card" aria-labelledby="home-ws-jobs-title">
        <div className="home-workspace-head">
          <h2 className="home-workspace-title" id="home-ws-jobs-title"><span className="home-module-icon"><ListChecks size={15} /></span>进行中任务</h2>
          <div className="home-workspace-head-meta">
            {running.length > 0 && <span className="home-count">{running.length} 个进行中</span>}
            {hasJobs && <button className="home-more-link" type="button" onClick={onOpenTaskCenter}>任务中心</button>}
          </div>
        </div>
        {!hasJobs ? <div className="home-workspace-empty"><p>暂时没有进行中的任务。新任务运行时会显示在这里；完成后的记录可在任务中心查看。</p><button className="home-btn" type="button" onClick={onOpenTaskCenter}>打开任务中心</button></div> : <ul className="home-workspace-list">{running.map((job) => <JobRow key={job.id} job={job} now={now} onOpen={onOpenTask} />)}{pending.length > 0 && <li className="home-workspace-group">待确认</li>}{pending.map((job) => <JobRow key={job.id} job={job} now={now} onOpen={onOpenTask} hideStatusWhen="待确认" />)}</ul>}
      </section>
      {weixin.connected && <section className="home-workspace-card" aria-labelledby="home-ws-weixin-title">
        <div className="home-workspace-head"><h2 className="home-workspace-title" id="home-ws-weixin-title"><span className="home-module-icon"><MessageCircle size={15} /></span>微信</h2>{weixin.unread_count > 0 && <span className="home-workspace-badge">{weixin.unread_count}</span>}</div>
        {weixin.unread_count > 0 ? <div className="home-weixin-unread"><p>有 <b>{weixin.unread_count}</b> 条未读消息。</p><a className="home-link-btn" href="#/settings/channels">去查看</a></div> : <div className="home-workspace-empty"><p>暂无未读消息。</p><a className="home-link-btn" href="#/settings/channels">微信设置</a></div>}
      </section>}
      <section className="home-workspace-card" aria-labelledby="home-ws-library-title">
        <div className="home-workspace-head">
          <h2 className="home-workspace-title" id="home-ws-library-title"><span className="home-module-icon"><Library size={15} /></span>资料库最近</h2>
          {libraryItems.length > 0 && <a className="home-more-link" href="#/files">查看全部</a>}
        </div>
        {workspace.library_recent.error ? <p className="home-workspace-block-error"><TriangleAlert size={14} />{workspace.library_recent.error}</p> : libraryItems.length === 0 ? <div className="home-workspace-empty"><p>暂无资料，收藏的资讯和笔记会显示在这里。</p><a className="home-btn" href="#/files">打开资料库</a></div> : <ul className="home-workspace-list">{libraryItems.map((item) => <LibraryRow key={item.id} item={item} now={now} onOpen={onOpenLibrarySource} />)}</ul>}
      </section>
    </div>
    {!weixin.connected && <section className="home-weixin-inline" aria-labelledby="home-ws-weixin-title">
      <h2 className="home-workspace-title" id="home-ws-weixin-title"><span className="home-module-icon"><MessageCircle size={15} /></span>微信</h2>
      <p>还没有绑定微信，绑定后未读消息会汇总到这里。</p>
      <a className="home-btn home-btn-primary" href="#/settings/channels">绑定微信</a>
    </section>}
  </div>;
}
