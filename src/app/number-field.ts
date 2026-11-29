/** NumberField format for whole numbers: no thousands separators, rounded on blur. */
export const INTEGER_FORMAT: Intl.NumberFormatOptions = { useGrouping: false, maximumFractionDigits: 0 }

/** Adapts a NumberField change (null while the box is empty) to a whole-number setter. */
export const onInteger = (set: (value: number) => void) => (value: number | null) => {
  if (value !== null) { set(Math.round(value)) }
}
