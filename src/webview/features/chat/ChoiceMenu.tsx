import { useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { Check, ChevronDown, type LucideIcon } from "lucide-react";

export interface MenuOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly shortLabel?: string;
  readonly description?: string;
}

interface ChoiceMenuProps<Value extends string> {
  readonly label: string;
  readonly options: readonly MenuOption<Value>[];
  readonly value: Value;
  readonly disabled: boolean;
  readonly icon: LucideIcon;
  readonly align?: "left" | "right";
  readonly compact?: boolean;
  readonly onChange: (value: Value) => void;
}

/**
 * 为模型和文件权限提供一致的单选菜单。
 * @param props 当前值、选项说明和选择回调。
 * @returns 支持键盘选择且焦点可返回触发按钮的菜单。
 */
export function ChoiceMenu<Value extends string>({
  label,
  options,
  value,
  disabled,
  icon: Icon,
  align = "left",
  compact = false,
  onChange,
}: ChoiceMenuProps<Value>) {
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const expanded = open && !disabled;
  const selected = options.find((option) => option.value === value);
  const selectedLabel = selected?.label ?? label;

  useLayoutEffect(() => {
    if (disabled) {
      setOpen(false);
    } else if (expanded) {
      menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    }
  }, [disabled, expanded]);

  function closeAndFocus(): void {
    trigger.current?.focus();
    setOpen(false);
  }

  function select(option: Value): void {
    closeAndFocus();
    if (option !== value) onChange(option);
  }

  function closeOnBlur(event: FocusEvent<HTMLDivElement>): void {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }

  /** 方向键仅移动候选焦点，点击或回车时才提交新值。 */
  function navigate(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape" && expanded) {
      event.stopPropagation();
      event.preventDefault();
      closeAndFocus();
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!expanded) {
        setOpen(true);
        return;
      }
      const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const direction = event.key === "ArrowUp" ? -1 : 1;
      const start = current < 0 ? (direction < 0 ? 0 : -1) : current;
      items[(start + direction + items.length) % items.length]?.focus();
    }
  }

  return (
    <div className={compact ? "choice-menu choice-menu--compact" : "choice-menu"} onBlur={closeOnBlur} onKeyDown={navigate}>
      <button
        aria-controls={expanded ? menuId : undefined}
        aria-description={selectedLabel}
        aria-expanded={expanded}
        aria-haspopup="menu"
        aria-label={label}
        className="choice-menu__trigger"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        ref={trigger}
        title={`${label} · ${selectedLabel}`}
        type="button"
      >
        <Icon aria-hidden="true" size={14} />
        <span aria-hidden="true" className="choice-menu__value">
          <span className={selected?.shortLabel ? "choice-menu__full-value" : undefined}>{selectedLabel}</span>
          {selected?.shortLabel && <span className="choice-menu__short-value">{selected.shortLabel}</span>}
        </span>
        <ChevronDown aria-hidden="true" className="choice-menu__chevron" size={11} />
      </button>

      {expanded && (
        <div aria-label={label} className={`choice-menu__panel choice-menu__panel--${align}`} id={menuId} ref={menu} role="menu">
          {options.map((option) => (
            <button
              aria-checked={option.value === value}
              className="choice-menu__option"
              key={option.value}
              onClick={() => select(option.value)}
              role="menuitemradio"
              tabIndex={-1}
              type="button"
            >
              <span className="choice-menu__copy">
                <span>{option.label}</span>
                {option.description && <span className="choice-menu__description">{option.description}</span>}
              </span>
              {option.value === value && <Check aria-hidden="true" size={15} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
