import { api } from "../api/client.ts";
import type { Room } from "../api/protocol.ts";
import { EditableName } from "./EditableName.tsx";

export function RoomTitleEditor({ room }: { room: Room }) {
  return (
    <EditableName
      value={room.name}
      roomTitle
      onSave={
        room.can_rename_room === true
          ? async (draft) => {
              if (
                !/^[-_a-z0-9\P{ASCII}]+$/iu.test(draft) ||
                /[\p{White_Space}\p{Cc}]/u.test(draft) ||
                Array.from(draft).length > 32
              ) {
                throw new Error(
                  "Use 1–32 characters with no spaces or ASCII punctuation except _ and -.",
                );
              }
              await api.updateRoom(room.id, { action: "rename", name: draft });
            }
          : undefined
      }
    />
  );
}
