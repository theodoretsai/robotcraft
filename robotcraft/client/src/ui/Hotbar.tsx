import { useMemo } from "react";
import { BLOCK_BY_NAME } from "shared";
import { getBlockColor, getBlockIconDataURL } from "../game/textures.ts";
import { getHotbar, getSelectedBlock, useStore } from "../state/store.ts";

const SLOT_COUNT = 9;
const iconCache = new Map<string, string>();

function blockIcon(block: string): string {
  const cached = iconCache.get(block);
  if (cached !== undefined) return cached;
  const src = getBlockIconDataURL(block, 32) || "";
  if (src) iconCache.set(block, src);
  return src;
}

function prettyBlockName(block: string): string {
  return block
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** Bottom-center 9-slot hotbar built from the player's placeable blocks. */
export function Hotbar() {
  const playerInventory = useStore((s) => s.playerInventory);
  const selectedSlot = useStore((s) => s.selectedSlot);

  const slots = useMemo(() => getHotbar(playerInventory), [playerInventory]);
  const selectedBlock = useMemo(
    () => getSelectedBlock({ playerInventory, selectedSlot }),
    [playerInventory, selectedSlot],
  );

  // Effective selected index, clamped to the filled slots (matches getSelectedBlock).
  const activeIndex = slots.length > 0 ? Math.max(0, Math.min(selectedSlot, slots.length - 1)) : -1;

  const icons = useMemo(() => {
    const map: Record<string, { src: string; color: string }> = {};
    for (const slot of slots) {
      const def = BLOCK_BY_NAME[slot.block];
      map[slot.block] = {
        src: blockIcon(slot.block),
        color: def ? getBlockColor(def.id) : "#8a8f98",
      };
    }
    return map;
  }, [slots]);

  return (
    <div className="hotbar-wrap">
      <div className={`hotbar-name${selectedBlock ? "" : " empty"}`}>
        {selectedBlock ? prettyBlockName(selectedBlock) : "No blocks — break some!"}
      </div>
      <div className="hotbar" role="toolbar" aria-label="Block hotbar">
        {Array.from({ length: SLOT_COUNT }, (_, i) => {
          const slot = slots[i];
          const selected = i === activeIndex;
          const icon = slot ? icons[slot.block] : undefined;
          const label = slot ? `${prettyBlockName(slot.block)} ×${slot.count}` : "Empty slot";
          return (
            <button
              key={i}
              type="button"
              tabIndex={-1}
              className={`hotbar-slot${selected ? " selected" : ""}${slot ? "" : " empty"}`}
              aria-label={label}
              aria-pressed={selected}
              title={slot ? `${label} — slot ${i + 1}` : `Slot ${i + 1}`}
              onClick={(e) => {
                e.currentTarget.blur();
                useStore.getState().setSelectedSlot(i);
              }}
            >
              <span className="slot-key" aria-hidden="true">
                {i + 1}
              </span>
              {slot && icon && (
                <>
                  {icon.src ? (
                    <img className="hotbar-icon" src={icon.src} alt="" draggable={false} />
                  ) : (
                    <span
                      className="hotbar-fallback"
                      style={{ background: icon.color }}
                      aria-hidden="true"
                    />
                  )}
                  <span className="slot-count">{slot.count}</span>
                </>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
