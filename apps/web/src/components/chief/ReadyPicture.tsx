import { useGT } from "gt-react";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export function ReadyPicture({
  src,
  title,
  className,
}: {
  src: string;
  title: string;
  className: string;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={gt`Look at the picture`}
            className={`cursor-pointer overflow-hidden rounded-lg border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${className}`}
          />
        }
      >
        <img alt={title} src={src} className="w-full" />
      </PopoverTrigger>
      <PopoverPopup side="right" align="end">
        <img alt={title} src={src} className="max-h-[70vh] max-w-full rounded-md object-contain" />
      </PopoverPopup>
    </Popover>
  );
}
