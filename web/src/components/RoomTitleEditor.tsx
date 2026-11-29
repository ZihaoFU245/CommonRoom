import type { Acknowledgement, Room } from "../api/protocol.ts";
import { EditableName } from "./EditableName.tsx";

export function RoomTitleEditor({
  room,
  onCommand,
}: {
  room: Room;
  onCommand: (text: string, room: string) => Promise<Acknowledgement>;
}) {
  const command = room.commands.some(({ name }) => name === "/room")
    ? `/room rename #${room.name}`
    : room.commands.some(({ name }) => name === "/rename")
      ? `/rename room ${room.name}`
      : undefined;
  const canEdit = command && room.permissions.includes("x:room.rename");
  return (
    <EditableName
      value={room.name}
      roomTitle
      onSave={
        canEdit
          ? async (draft) => {
              // Match the room command's unquoted name argument and Unicode character limit.
              if (
                !/^[-_a-z0-9\P{ASCII}]+$/iu.test(draft) ||
                /[\p{White_Space}\p{Cc}]/u.test(draft) ||
                Array.from(draft).length > 32
              ) {
                throw new Error(
                  "Use 1–32 characters with no spaces or ASCII punctuation except _ and -.",
                );
              }
              const result = await onCommand(`${command} ${draft}`, room.name);
              if (result.kind === "error") throw new Error(result.text);
            }
          : undefined
      }
    />
  );
}
