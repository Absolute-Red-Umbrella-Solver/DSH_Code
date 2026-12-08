import {
  Check, ChevronRight, CircleAlert, FileDiff, FilePenLine, FilePlus2, FileSearch, Files, LoaderCircle, Search, Square, Terminal, Undo2,
} from "lucide-react";
import type { ChatActivity } from "../../../shared/protocol/chat.ts";
import { isWriteActivity, type ChatWriteChange } from "../../../shared/protocol/toolActivity.ts";
import type { ChatTurnChanges } from "../../../shared/protocol/turnChanges.ts";
import "./chatActivity.css";

const TOOLS = {
  read: { label: "读取文件", icon: FileSearch },
  glob: { label: "查找文件", icon: Files },
  grep: { label: "搜索内容", icon: Search },
  write: { label: "写入文件", icon: FilePlus2 },
  edit: { label: "编辑文件", icon: FilePenLine },
  run_command: { label: "执行命令", icon: Terminal },
};

const STATUSES = {
  running: { label: "进行中", icon: LoaderCircle },
  succeeded: { label: "已完成", icon: Check },
  failed: { label: "失败", icon: CircleAlert },
  cancelled: { label: "已取消", icon: Square },
};

/** 在提问之后按启动顺序显示工具活动，已展开的卡片随同一条活动更新。 */
export function ChatActivityTimeline({
  activities = [], review, canRevert, openDiff, revert,
}: {
  readonly activities?: readonly ChatActivity[];
  readonly review?: ChatTurnChanges;
  readonly canRevert?: boolean;
  readonly openDiff?: (id: string, path: string) => void;
  readonly revert?: (id: string) => void;
}) {
  if (!activities.length && !review) return null;
  return (
    <li className="chat-activity-timeline">
      {activities.length > 0 && (
        <ol aria-label="工具活动" className="chat-activity-timeline__items">
          {activities.map((activity) => (
            <li key={activity.id}><ActivityCard activity={activity} review={review} openDiff={openDiff} /></li>
          ))}
        </ol>
      )}
      {review && <TurnReview review={review} canRevert={canRevert} openDiff={openDiff} revert={revert} />}
    </li>
  );
}

function ActivityCard({ activity, review, openDiff }: {
  readonly activity: ChatActivity;
  readonly review?: ChatTurnChanges;
  readonly openDiff?: (id: string, path: string) => void;
}) {
  const { label: tool, icon: ToolIcon } = TOOLS[activity.tool];
  const { label: status, icon: StatusIcon } = STATUSES[activity.status];
  const writeClass = isWriteActivity(activity.tool) ? " chat-activity--write" : "";
  return (
    <details className={`chat-activity chat-activity--${activity.status}${writeClass}`}>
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
          <span>{activity.change?.operation === "create" ? "新建文件" : tool}</span>
          <span className="chat-activity__status">{status}</span>
          {activity.change && <WriteCounts change={activity.change} />}
          {activity.exitCode !== undefined && <span>退出码 {activity.exitCode}</span>}
          {activity.durationMs !== undefined && <span>{formatDuration(activity.durationMs)}</span>}
        </div>
        {activity.reason && <p className="chat-activity__reason">{activity.reason}</p>}
        {Boolean(activity.files?.length) && (
          <ul className="chat-activity__files">
            {activity.files?.map((file) => (
              <li key={file}>
                {activity.status === "succeeded" && activity.change && review && openDiff
                  && review.files.some(({ path }) => path === file)
                  ? <DiffButton path={file} open={() => openDiff(review.id, file)} />
                  : <code>{file}</code>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function TurnReview({ review, canRevert, openDiff, revert }: {
  readonly review: ChatTurnChanges;
  readonly canRevert?: boolean;
  readonly openDiff?: (id: string, path: string) => void;
  readonly revert?: (id: string) => void;
}) {
  const total = review.files.reduce((sum, file) => ({
    added: sum.added + file.added,
    removed: sum.removed + file.removed,
    approximate: sum.approximate || file.approximate === true,
  }), { added: 0, removed: 0, approximate: false });
  return (
    <section aria-label="本轮变更" className="chat-turn-review">
      <div className="chat-turn-review__header">
        <span>修改 {review.files.length} 个文件</span>
        <LineCounts {...total} />
        {review.reverted
          ? <span>撤销已处理</span>
          : revert && <button
            aria-label="撤销本轮修改"
            className="chat-icon-button chat-turn-review__undo"
            disabled={!canRevert}
            onClick={() => revert(review.id)}
            title="撤销本轮修改"
            type="button"
          ><Undo2 aria-hidden="true" size={14} /></button>}
      </div>
      <ul className="chat-activity__files">
        {review.files.map(({ path }) => (
          <li key={path}>{openDiff ? <DiffButton path={path} open={() => openDiff(review.id, path)} /> : <code>{path}</code>}</li>
        ))}
      </ul>
    </section>
  );
}

function WriteCounts({ change }: { readonly change: ChatWriteChange }) {
  if (change.approximate) return <span className="chat-activity__counts">大量修改</span>;
  return <LineCounts added={change.added} removed={change.operation === "update" ? change.removed : undefined} />;
}

function LineCounts({ added, removed, approximate }: {
  readonly added: number;
  readonly removed?: number;
  readonly approximate?: boolean;
}) {
  return (
    <span className="chat-activity__counts" title={approximate ? "大量变更，行数为近似值" : (removed === undefined ? "新增行数" : "增删行数")}>
      {approximate && <span>约 </span>}<span className="chat-activity__added">+{added}</span>
      {removed !== undefined && <>{" / "}<span className="chat-activity__removed">-{removed}</span></>}
    </span>
  );
}

function DiffButton({ path, open }: { readonly path: string; readonly open: () => void }) {
  return (
    <button aria-label={`查看 ${path} 的变更`} className="chat-activity__diff" onClick={open} title="查看文件变更" type="button">
      <FileDiff aria-hidden="true" size={13} />
      <code>{path}</code>
    </button>
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
