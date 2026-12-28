import type { PluginInitiativeWave } from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import { useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";

import { waveStopped, waveUnstarted } from "./board.logic";
import { PartRow } from "./PartRow";

export function WaveGroup({
  wave,
  closed,
  previousName,
  now,
  onOpenPart,
}: {
  readonly wave: PluginInitiativeWave;
  readonly closed: boolean;
  readonly previousName: string | null;
  readonly now: string;
  readonly onOpenPart: (partId: string) => void;
}) {
  const gt = useGT();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? wave.state === "active";
  const title =
    wave.moreParts > 0
      ? gt`${{ name: wave.name }} and ${plural({ count: wave.moreParts }, { one: part`${{ count: wave.moreParts }} more branch`, other: part`${{ count: wave.moreParts }} more branches` })}`
      : wave.name;
  const state =
    wave.state === "done"
      ? gt`done`
      : closed
        ? null
        : wave.state === "active"
          ? waveUnstarted(wave)
            ? gt`up next`
            : waveStopped(wave)
              ? gt`not running`
              : gt`in progress`
          : previousName === null
            ? gt`waiting`
            : gt`waits on ${{ name: previousName }}`;

  return (
    <Collapsible open={open} onOpenChange={setUserOpen}>
      <CollapsibleTrigger
        render={
          <CollapsibleSectionHeader
            expanded={open}
            tone="emphasized"
            variant="panel"
            wrap
            accessory={
              <span className="shrink-0 font-normal text-muted-foreground tabular-nums">
                {gt`${{ settled: wave.partsSettled }} of ${{ total: wave.partsTotal }} settled`}
              </span>
            }
          />
        }
      >
        {title
          ? gt`Stage ${{ number: wave.number }} in the initiative · ${{ title }}`
          : gt`Stage ${{ number: wave.number }} in the initiative`}{" "}
        {state === null ? null : (
          <span className="ms-1 font-normal text-muted-foreground">{gt`· ${{ state }}`}</span>
        )}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col pt-1">
          {wave.parts.map((part) => (
            <PartRow key={part.id} part={part} now={now} onOpen={onOpenPart} />
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
