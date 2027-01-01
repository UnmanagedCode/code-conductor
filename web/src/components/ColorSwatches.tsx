import { CheckIcon } from 'lucide-react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';
import { TOPIC_COLORS } from '@shared/topics';

/** The first palette colour not in `used`, else the first of all. */
export function firstUnusedColor(used: Iterable<string>): string {
  const taken = new Set(used);
  return (TOPIC_COLORS.find((c) => !taken.has(c.id)) ?? TOPIC_COLORS[0]).id;
}

/** The palette as a radio group of swatches; `labelledBy` is the id of its visible label. */
export function ColorSwatches({ value, onChange, labelledBy }: { value: string; onChange: (id: string) => void; labelledBy: string }) {
  return (
    <RadioGroupPrimitive.Root aria-labelledby={labelledBy} value={value} onValueChange={onChange} className="flex flex-wrap gap-2">
      {TOPIC_COLORS.map((c) => (
        <RadioGroupPrimitive.Item
          key={c.id}
          value={c.id}
          aria-label={c.id}
          className="grid size-8 place-items-center rounded-lg text-white outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 data-[state=checked]:ring-2 data-[state=checked]:ring-foreground data-[state=checked]:ring-offset-2"
          style={{ backgroundColor: c.color }}
        >
          <RadioGroupPrimitive.Indicator><CheckIcon className="size-4" /></RadioGroupPrimitive.Indicator>
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}
