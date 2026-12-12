import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";

export const ContactInfoContext = createContext<
  (name: string, anchor: HTMLElement) => void
>(() => {});

export function ContactInfoTrigger({
  name,
  children,
  avatar = false,
}: {
  name: string;
  children: ComponentChildren;
  avatar?: boolean;
}) {
  const open = useContext(ContactInfoContext);
  const names = useContext(DisplayNamesContext);
  const label = Object.hasOwn(names, name) ? (names[name] ?? name) : name;
  return (
    <button
      type="button"
      class={`contact-info-trigger${avatar ? " message-avatar-trigger" : ""}`}
      aria-label={`View ${label}’s contact info`}
      onClick={(event) => open(name, event.currentTarget)}
    >
      {children}
    </button>
  );
}
