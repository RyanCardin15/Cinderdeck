import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import styles from "./excelStudio.module.css";

function renderPrimitive(value: unknown) {
  if (value === null) return <span className={styles.jsonNull}>null</span>;
  if (value === undefined) return <span className={styles.jsonNull}>undefined</span>;
  if (typeof value === "string") {
    const display = value.length > 260 ? `${value.slice(0, 260)}...` : value;
    return <span className={styles.jsonString}>{JSON.stringify(display)}</span>;
  }
  if (typeof value === "number") return <span className={styles.jsonNumber}>{String(value)}</span>;
  if (typeof value === "boolean") return <span className={styles.jsonBool}>{String(value)}</span>;
  return <span>{String(value)}</span>;
}

function JsonNode({
  name,
  value,
  depth,
  maxDepth,
}: {
  readonly name?: string;
  readonly value: unknown;
  readonly depth: number;
  readonly maxDepth: number;
}) {
  const isArray = Array.isArray(value);
  const isObject = typeof value === "object" && value !== null;
  const [open, setOpen] = useState(depth < 1);

  if (!isObject || depth >= maxDepth) {
    const collapsedObject = isArray ? `[Array(${value.length})]` : "{...}";
    return (
      <div className={styles.jsonNode}>
        <span>
          {name !== undefined ? <span className={styles.jsonKey}>{name}: </span> : null}
          {isObject ? (
            <span className={styles.jsonNull}>{collapsedObject}</span>
          ) : (
            renderPrimitive(value)
          )}
        </span>
      </div>
    );
  }

  const entries = isArray
    ? value.map((item, idx) => [String(idx), item] as const)
    : Object.entries(value as Record<string, unknown>);

  const summary = isArray
    ? `Array(${entries.length})`
    : `{${entries
        .slice(0, 3)
        .map(([k]) => k)
        .join(", ")}${entries.length > 3 ? ", ..." : ""}}`;

  return (
    <div className={styles.jsonNode}>
      <button
        type="button"
        className={styles.jsonToggle}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
        {name !== undefined ? <span className={styles.jsonKey}>{name}: </span> : null}
        <span className={styles.jsonNull}>{summary}</span>
      </button>
      {open ? (
        <div className={styles.jsonChildren}>
          {entries.slice(0, 100).map(([key, child]) => (
            <JsonNode key={key} name={key} value={child} depth={depth + 1} maxDepth={maxDepth} />
          ))}
          {entries.length > 100 ? (
            <span className={styles.jsonNull}>
              <T>
                ... <Var>{entries.length - 100}</Var> more items
              </T>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function JsonTree({
  value,
  maxDepth = 5,
  showCopy = false,
}: {
  readonly value: unknown;
  readonly maxDepth?: number;
  readonly showCopy?: boolean;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);

  return (
    <div className={styles.jsonTree}>
      {showCopy ? (
        <div className={styles.inlineActions} style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className={styles.quickBtn}
            aria-label={gt`Copy JSON value`}
            onClick={() => {
              let serialized = "";
              try {
                serialized = JSON.stringify(value, null, 2);
              } catch {
                serialized = String(value);
              }
              void navigator.clipboard?.writeText(serialized);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            <CopyIcon size={11} /> {copied ? <T>Copied</T> : <T>Copy</T>}
          </button>
        </div>
      ) : null}
      <JsonNode value={value} depth={0} maxDepth={maxDepth} />
    </div>
  );
}
