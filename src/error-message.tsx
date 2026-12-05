import { useLayoutEffect, useRef } from "react";

/**
 * An error whose first line says what failed and whose later lines are a command's output (a hook, Git), where line
 * breaks matter and the failure is usually at the end. The output opens scrolled to its end. The caller owns the
 * wrapper, its colour and its role.
 */
export function ErrorMessage({ error }: { error: string }) {
  const [summary, ...rest] = error.split("\n");
  const detail = rest.join("\n").trim();
  const output = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [detail]);
  if (!detail) return <p>{error}</p>;
  return (
    <>
      <p>{summary}</p>
      <pre
        ref={output}
        className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-[11px] leading-5 text-foreground/80"
      >
        {detail}
      </pre>
    </>
  );
}
