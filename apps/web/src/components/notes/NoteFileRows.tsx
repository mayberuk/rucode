import { useGT } from "gt-react";
import { DownloadIcon, FileIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Spinner } from "~/components/ui/spinner";
import { formatBytes } from "~/lib/formatBytes";

export interface NoteFileRow {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
  /** Where to download it from; null while there is nowhere yet. */
  readonly href: string | null;
  readonly status: "ready" | "uploading" | "failed";
  readonly removable: boolean;
}

/** A note's files that are not shown as pictures. */
export function NoteFileRows(props: {
  readonly items: ReadonlyArray<NoteFileRow>;
  readonly onRemove?: (id: string) => void;
  readonly onRetry?: (id: string) => void;
}) {
  const gt = useGT();
  if (props.items.length === 0) return null;
  return (
    <ul className="flex min-w-0 max-w-full flex-col items-start gap-1.5" aria-label={gt`Files`}>
      {props.items.map((item) => (
        <li key={item.id} className="flex min-w-0 max-w-full items-center gap-1">
          <Button
            variant="secondary"
            size="sm-multiline"
            className="min-w-0 shrink"
            {...(item.href === null
              ? { disabled: true }
              : { render: <a href={item.href} download={item.name} /> })}
          >
            {item.status === "uploading" ? (
              <Spinner size="sm" aria-label={gt`Uploading ${{ name: item.name }}`} />
            ) : (
              <FileIcon aria-hidden />
            )}
            <span className="min-w-0 text-start wrap-anywhere">{item.name}</span>
            <span className="shrink-0 font-normal text-muted-foreground">
              {formatBytes(item.sizeBytes)}
            </span>
            {item.href === null ? null : <DownloadIcon aria-hidden />}
          </Button>
          {item.status === "failed" && props.onRetry !== undefined ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Retry upload for ${{ name: item.name }}`}
              onClick={() => props.onRetry?.(item.id)}
            >
              <RefreshIcon />
            </Button>
          ) : null}
          {item.removable && props.onRemove !== undefined ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Remove ${{ name: item.name }}`}
              onClick={() => props.onRemove?.(item.id)}
            >
              <XIcon />
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
