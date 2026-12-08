import { Check, ChevronRight, CircleAlert, FileSearch, Files, LoaderCircle, Search, Square } from "lucide-react";
import type { ChatActivity } from "../../../shared/protocol/chat.ts";
import "./chatActivity.css";

const TOOLS = {
  read: { label: "读取文件", icon: FileSearch },
  glob: { label: "查找文件", icon: Files },
  grep: { label: "搜索内容", icon: Search },
};

const STATUSES = {
  running: { label: "进行中", icon: LoaderCircle },
  succeeded: { label: "已完成", icon: Check },
  failed: { label: "失败", icon: CircleAlert },
  cancelled: { label: "已取消", icon: Square },
};

/** 在提问之后按启动顺序显示工具活动，已展开的卡片随同一条活动更新。 */
export function ChatActivityTimeline({ activities }: { readonly activities: readonly ChatActivity[] }) {
  if (!activities.length) return null;
  return (
    <li className="chat-activity-timeline">
      <ol aria-label="工具活动" className="chat-activity-timeline__items">
        {activities.map((activity) => <li key={activity.id}><ActivityCard activity={activity} /></li>)}
      </ol>
    </li>
  );
}

function ActivityCard({ activity }: { readonly activity: ChatActivity }) {
  const { label: tool, icon: ToolIcon } = TOOLS[activity.tool];
  const { label: status, icon: StatusIcon } = STATUSES[activity.status];
  return (
    <details className={`chat-activity chat-activity--${activity.status}`}>
      <summary className="chat-activity__summary">
        <ChevronRight aria-hidden="true" className="chat-activity__toggle" size={12} />
        <ToolIcon aria-hidden="true" size={13} />
        <span className="chat-activity__summary-text" title={activity.summary}>{activity.summary}</span>
        <span className="chat-activity__status" title={status}>
          <StatusIcon aria-hidden="true" size={13} />
          <span className="chat__sr-only">{status}</span>
        </span>
      </summary>
      <div className="chat-activity__detail">
        <div className="chat-activity__metadata">
          <span>{tool}</span>
          <span className="chat-activity__status">{status}</span>
          {activity.durationMs !== undefined && <span>{formatDuration(activity.durationMs)}</span>}
        </div>
        {activity.reason && <p className="chat-activity__reason">{activity.reason}</p>}
        {Boolean(activity.files?.length) && (
          <ul className="chat-activity__files">
            {activity.files?.map((file) => <li key={file}><code>{file}</code></li>)}
          </ul>
        )}
      </div>
    </details>
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
