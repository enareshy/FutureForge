import * as React from "react";
import { cn } from "./cn.ts";

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
}

interface Props {
  label: string;
  /** The chosen option, or null. Typing over a choice clears it. */
  value: PickerOption | null;
  onChange: (option: PickerOption | null) => void;
  /**
   * Options for what is typed: a list, or a promise of one (a server search). Called again as the person types, and again when this function
   * changes (the list it searches has loaded), so keep it stable with useCallback or useMemo: a new function on every render searches every render.
   */
  search: (text: string) => PickerOption[] | Promise<PickerOption[]>;
  placeholder?: string;
  hint?: string;
  invalid?: boolean;
  disabled?: boolean;
  /** Shown when nothing matches. */
  emptyText?: string;
  className?: string;
}

/**
 * Pick a record by typing part of its name or number, instead of typing its exact code: a combobox (WAI-ARIA pattern), so arrow keys move through
 * the matches, Enter picks one and Escape closes the list.
 */
export function SearchPicker({ label, value, onChange, search, placeholder, hint, invalid, disabled, emptyText = "Nothing matches.", className }: Props) {
  const id = React.useId();
  const listId = `${id}-list`;
  const [text, setText] = React.useState(value?.label ?? "");
  const [open, setOpen] = React.useState(false);
  const [options, setOptions] = React.useState<PickerOption[]>([]);
  const [active, setActive] = React.useState(0);
  // The text the options shown were found for: until the current text has been searched, the list says "Searching…", not "Nothing matches".
  const [searchedFor, setSearchedFor] = React.useState<string | null>(null);

  // A choice made from outside (editing a saved record) shows its name.
  React.useEffect(() => {
    if (value) setText(value.label);
  }, [value?.value]);

  React.useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const query = value && text === value.label ? "" : text.trim();
    const timer = setTimeout(async () => {
      try {
        const found = await search(query);
        if (live) {
          setOptions(found || []);
          setActive(0);
          setSearchedFor(text);
        }
      } catch {
        if (live) {
          setOptions([]);
          setSearchedFor(text);
        }
      }
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, text, search]);

  const pick = (option: PickerOption) => {
    onChange(option);
    setText(option.label);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActive((a) => Math.min(a + 1, options.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" && open && options[active]) {
      e.preventDefault();
      pick(options[active]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className={cn("relative flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-sm font-semibold text-muted">{label}</label>
      <input
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && options[active] ? `${listId}-${active}` : undefined}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        disabled={disabled}
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          if (value) onChange(null);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={onKeyDown}
        className={cn(
          "h-11 w-full rounded-ui border bg-surface px-3 text-base text-foreground placeholder:text-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-60",
          invalid ? "border-danger" : "border-border"
        )}
      />
      {hint ? <p className="m-0 text-sm text-muted">{hint}</p> : null}
      {open ? (
        <ul id={listId} role="listbox" aria-label={label} className="absolute top-full right-0 left-0 z-30 m-0 mt-1 max-h-72 list-none overflow-auto rounded-ui border border-border bg-surface p-1 shadow-lg">
          {options.map((option, i) => (
            <li
              key={option.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(option);
              }}
              onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-pointer items-baseline justify-between gap-3 rounded-md px-3 py-2 text-sm", i === active ? "bg-surface-2" : "")}
            >
              <span className="font-semibold text-foreground">{option.label}</span>
              {option.hint ? <span className="text-xs text-muted">{option.hint}</span> : null}
            </li>
          ))}
          {!options.length ? <li className="px-3 py-2 text-sm text-muted" aria-disabled="true">{searchedFor === text ? emptyText : "Searching…"}</li> : null}
        </ul>
      ) : null}
    </div>
  );
}
