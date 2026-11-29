import { t } from "./i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";

export type MenuItem =
  | "-"
  | {
      label: string;
      shortcut?: string;
      disabled?: boolean;
      checked?: boolean;
      danger?: boolean;
      /** Toggles keep the menu open so several can be changed in a row. */
      keepOpen?: boolean;
      run?: () => void;
      items?: MenuItem[];
    };
export interface MenuDef {
  label: string;
  items: MenuItem[];
}

/** A dropdown list; items with `items` open a submenu on hover. */
export function MenuList({
  items,
  close,
  style,
}: {
  items: MenuItem[];
  close: () => void;
  style?: React.CSSProperties;
}) {
  const [sub, setSub] = useState<number>();
  const ref = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState({ x: 0, y: 0 });
  // Keep the list inside the window.
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setShift({
      x: Math.min(0, window.innerWidth - 8 - r.right),
      y: Math.min(0, window.innerHeight - 8 - r.bottom),
    });
  }, []);
  return (
    <div
      className="menu-list"
      role="menu"
      ref={ref}
      style={{ ...style, translate: `${shift.x}px ${shift.y}px` }}
    >
      {items.map((item, i) =>
        item === "-" ? (
          <div key={i} className="menu-sep" role="separator" />
        ) : (
          <div
            key={i}
            className="menu-entry"
            onMouseEnter={() => setSub(item.items ? i : undefined)}
          >
            <button
              role="menuitem"
              className={"menu-item" + (item.danger ? " danger" : "")}
              disabled={item.disabled || (item.items && !item.items.length)}
              aria-haspopup={item.items ? "menu" : undefined}
              onClick={() => {
                if (item.items) return setSub(i);
                if (!item.keepOpen) close();
                item.run?.();
              }}
            >
              <span className="menu-check">{item.checked && <Check size={13} />}</span>
              <span className="menu-label">{item.label}</span>
              {item.shortcut && <kbd>{item.shortcut}</kbd>}
              {item.items && <ChevronRight size={13} className="menu-more" />}
            </button>
            {item.items && sub === i && !item.disabled && (
              <MenuList items={item.items} close={close} style={{ left: "100%", top: -5 }} />
            )}
          </div>
        ),
      )}
    </div>
  );
}

function useDismiss(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-menu]")) close();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    const blur = () => close();
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [open, close]);
}

/** Classic menu bar: click to open, hover to move between menus while one is open. */
export function MenuBar({ menus }: { menus: MenuDef[] }) {
  const [open, setOpen] = useState<number>();
  const close = () => setOpen(undefined);
  useDismiss(open !== undefined, close);
  return (
    <nav className="menubar" data-menu aria-label={t("Main menu")}>
      {menus.map((m, i) => (
        <div key={m.label} className="menubar-entry">
          <button
            className={"menubar-button" + (open === i ? " open" : "")}
            aria-haspopup="menu"
            aria-expanded={open === i}
            onClick={() => setOpen(open === i ? undefined : i)}
            onMouseEnter={() => open !== undefined && setOpen(i)}
          >
            {m.label}
          </button>
          {open === i && (
            <MenuList items={m.items} close={close} style={{ top: "100%", left: 0 }} />
          )}
        </div>
      ))}
    </nav>
  );
}

/** A menu at the pointer, for right-click. */
export function ContextMenu({
  at,
  items,
  close,
}: {
  at: { x: number; y: number };
  items: MenuItem[];
  close: () => void;
}) {
  useDismiss(true, close);
  return (
    <div data-menu className="context-menu" style={{ left: at.x, top: at.y }}>
      <MenuList items={items} close={close} />
    </div>
  );
}
