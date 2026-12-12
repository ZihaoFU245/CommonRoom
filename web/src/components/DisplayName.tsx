import { ContactInfoTrigger } from "./ContactInfoTrigger.tsx";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";
import { useContext } from "preact/hooks";

export function DisplayName({
  name,
  interactive = false,
}: {
  name: string;
  interactive?: boolean;
}) {
  const names = useContext(DisplayNamesContext);
  const label = Object.hasOwn(names, name) ? (names[name] ?? name) : name;
  if (interactive)
    return <ContactInfoTrigger name={name}>{label}</ContactInfoTrigger>;
  return <span title={name}>{label}</span>;
}
