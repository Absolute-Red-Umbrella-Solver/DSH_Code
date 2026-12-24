import { useId, type MouseEvent } from "react";
import brandImage from "./dsh-code.png";
import "./chatBrandMark.css";

// 按原图 337 x 238 的坐标保留鲸鱼轮廓，让水面、星光和标题不随它跳动。
const whaleOutline = `
  M144.5 54.2 C151 54.2 156.6 55.7 158.7 54.1 C162 51.6 170.2 49.1 174 49.1
  C177.5 49.1 179.5 49.7 179.5 52.4 C179.5 55.4 175 54.9 175 58.1
  C175 61.9 180 64.7 184 68.7 C190.4 75.1 197.2 82.7 205.1 85.8
  Q206.4 86.4 206.9 84.3 L207.6 81.8 Q207.7 81 206.7 80.2
  C200.4 74.6 196.3 66.9 196.3 59 C196.3 52.6 197.9 46.7 202 46.7
  C205.9 46.7 202.1 53.8 210.2 56.8 C214.2 58.3 217.1 61.7 218.4 66
  Q218.8 67.1 219.7 65.5 C222.8 60.8 225.1 61.8 229.3 61.6
  C232.8 61.5 236.9 59.2 239.4 56.4 C241.4 54.5 243.6 55.1 243.5 57.7
  C243.4 68.7 239.8 76.4 231.1 81.2 C227.9 83 224.8 83.1 222.6 83.3
  Q221.2 83.3 221.1 85 C220.3 102.1 214.7 115.9 203.7 127.7
  Q202 129.7 212.1 132.5 C217.2 133.9 216.7 139.7 210.9 141
  C205.8 142.3 197.9 141.9 193 139.9 Q191.5 139.3 190.3 140.4
  C182.7 147.6 173 150.3 161 150.3 C145.1 150.3 135.3 146.1 125.3 136.9
  C112.1 124.6 105.9 111 105.9 97 C105.9 77.1 120 54.2 144.5 54.2 Z`;

/** 直接将各层定位到起跳帧，连续点击也只播放一组动画。 */
function replayJump(event: MouseEvent<HTMLButtonElement>): void {
  for (const animation of event.currentTarget.getAnimations({ subtree: true })) {
    animation.currentTime = Math.max(0, animation.effect?.getTiming().delay ?? 0);
  }
}

/** 空会话私有的品牌动效，不读写聊天状态。 */
export function ChatBrandMark() {
  const id = useId();
  return (
    <button
      aria-label="重播鲸鱼跃出水面"
      className="chat__brand-mark"
      onClick={replayJump}
      title="重播鲸鱼跃出水面"
      type="button"
    >
      <svg aria-hidden="true" viewBox="0 0 337 173">
        <defs>
          <clipPath id={`${id}-whale`}><path d={whaleOutline} /></clipPath>
          <linearGradient id={`${id}-fade`} gradientUnits="userSpaceOnUse" x1="0" y1="143" x2="0" y2="162">
            <stop stopColor="white" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <mask id={`${id}-surface`} maskUnits="userSpaceOnUse" x="0" y="-90" width="337" height="252">
            <rect y="-90" width="337" height="252" fill={`url(#${id}-fade)`} />
          </mask>
          <linearGradient id={`${id}-orbit`}>
            <stop stopColor="#00caff" />
            <stop offset=".22" stopColor="#006dff" stopOpacity=".15" />
            <stop offset=".55" stopColor="#006dff" stopOpacity="0" />
            <stop offset=".8" stopColor="#006dff" stopOpacity=".28" />
            <stop offset="1" stopColor="#00caff" />
          </linearGradient>
        </defs>
        <path className="chat-brand__stars" d="M97 28 Q98 38 108 39 Q98 40 97 50 Q96 40 86 39 Q96 38 97 28
          M252 145 Q253 154 262 155 Q253 156 252 165 Q251 156 242 155 Q251 154 252 145" />
        <ellipse className="chat-brand__orbit" cx="173" cy="118" rx="114" ry="32"
          transform="rotate(-10 173 118)" stroke={`url(#${id}-orbit)`} />
        <ellipse className="chat-brand__light" cx="167" cy="147" rx="65" ry="9" />
        <ellipse className="chat-brand__wave" cx="167" cy="147" rx="70" ry="10" />
        <path className="chat-brand__mist" d="M82 146 l-1 -1 M97 138 v-2 M109 149 h-1 M125 132 l-1 -1
          M216 145 v-1 M229 130 l1 -2 M242 148 l1 -1 M255 141 v-1" />
        <g mask={`url(#${id}-surface)`}>
          <g className="chat-brand__jump">
            <image className="chat-brand__float" clipPath={`url(#${id}-whale)`} href={brandImage} width="337" height="238" />
          </g>
        </g>
        <g className="chat-brand__splash">
          <ellipse cx="167" cy="148" rx="78" ry="5" />
          <path d="M113 145 q-6 -11 -16 -13 M128 144 l-5 -14 M90 138 l-3 -2
            M204 143 q6 -13 14 -17 M220 143 q8 -7 16 -7 M235 117 l2 -3 M106 116 l-2 -3" />
        </g>
      </svg>
    </button>
  );
}
