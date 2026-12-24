import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronDown } from "lucide-react";
import { Badge } from "./components/ui/badge";
import { floatClass } from "./components/ui/overlay";
import { cn } from "./lib/utils";
import { statusTone, type Status } from "./model.js";

export type StatusMove = {
  label: string;
  /** What the move does, or why it can't be made now. */
  says: string;
  disabled?: boolean;
  onSelect: () => void;
};

export const statusLabel = (status: Status) =>
  status === "done" || status === "archived" ? "finished" : status;

/** The card's status. With moves to offer, it is a button that opens them. */
export function CardStatusMenu({
  status,
  moves,
}: {
  status: Status;
  moves: StatusMove[];
}) {
  const badge = (
    <Badge tone={statusTone[status]} hollow={status === "running"}>
      {statusLabel(status)}
      {moves.length > 0 && <ChevronDown aria-hidden size={13} />}
    </Badge>
  );
  if (!moves.length) return badge;
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={`Status: ${statusLabel(status)}. Change it`}
        className="inline-flex h-6.5 cursor-pointer items-center rounded-house border border-ink-faint bg-paper px-2 hovered:border-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pen"
      >
        {badge}
      </Menu.Trigger>
      {/* Not in a portal: inside the dialog, its keys and clicks count as the dialog's to the board and to Radix. */}
      <Menu.Content
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          floatClass,
          "z-50 w-[min(330px,calc(100vw-3rem))] p-1 shadow-ink",
        )}
      >
        {moves.map((move) => (
          <Menu.Item
            key={move.label}
            disabled={move.disabled}
            onSelect={move.onSelect}
            className="cursor-pointer rounded-house px-2.5 py-2 outline-none data-[disabled]:cursor-not-allowed data-[highlighted]:bg-pen-wash"
          >
            <span
              className={cn(
                "block text-[13px] font-medium",
                move.disabled && "text-ink-muted",
              )}
            >
              {move.label}
            </span>
            <span className="block text-xs text-ink-muted">{move.says}</span>
          </Menu.Item>
        ))}
      </Menu.Content>
    </Menu.Root>
  );
}
