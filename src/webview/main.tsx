import { createRoot } from "react-dom/client";
import { ChatView } from "./features/chat/ChatView.tsx";
import "./features/chat/chat.css";

// 宿主提供唯一的挂载节点及本地资源地址，浏览器入口只负责挂载聊天面板。
const container = document.getElementById("root");
if (!container) throw new Error("无法加载聊天面板，缺少挂载节点");

createRoot(container).render(<ChatView />);
