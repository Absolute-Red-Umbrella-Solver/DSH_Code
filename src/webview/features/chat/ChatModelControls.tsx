import { BrainCircuit, Cpu } from "lucide-react";
import { chatModels, type ChatModelId, type ReasoningEffort } from "../../../shared/protocol/chat.ts";
import { ChoiceMenu, type MenuOption } from "./ChoiceMenu.tsx";
import { formatTokenCount } from "./ContextUsageMeter.tsx";
import type { useChat } from "./useChat.ts";

const EFFORT_LABELS: Record<ReasoningEffort, Omit<MenuOption<ReasoningEffort>, "value">> = {
  off: { label: "关闭", shortLabel: "关" },
  low: { label: "低" },
  high: { label: "高" },
  max: { label: "最高" },
};

/** 模型目录区分演示与 SDK。仅为声明支持推理档位的模型显示推理选项。 */
export function ChatModelControls({ chat }: { readonly chat: ReturnType<typeof useChat> }) {
  const models = chat.runtime ? chatModels(chat.runtime) : [];
  const modelOptions: readonly MenuOption<ChatModelId>[] = models.map((model) => ({
    value: model.id,
    label: model.label,
    shortLabel: model.label.replace(/^DeepSeek /i, ""),
    description: "capabilities" in model
      ? `${model.contextLimit.toLocaleString("zh-CN")} tokens · ${model.capabilities.image ? "支持图像" : "仅文本"}`
      : `演示容量 ${formatTokenCount(model.contextLimit)} tokens`,
  }));
  const selected = models.find((model) => model.id === chat.modelId);
  const efforts = selected && "reasoningEfforts" in selected ? selected.reasoningEfforts : undefined;

  return (
    <>
      <ChoiceMenu
        disabled={!chat.canConfigure}
        icon={Cpu}
        label="选择模型"
        onChange={chat.setModel}
        options={modelOptions}
        value={chat.modelId}
      />
      {efforts && chat.reasoningEffort && (
        <ChoiceMenu
          disabled={!chat.canConfigure}
          icon={BrainCircuit}
          label="推理强度"
          onChange={chat.setReasoningEffort}
          options={efforts.map((value) => ({ value, ...EFFORT_LABELS[value] }))}
          value={chat.reasoningEffort}
        />
      )}
    </>
  );
}
