export const DEFAULT_STABILIZER_STRENGTH = 0.35;
export const MAX_STABILIZER_PERCENT = 95;

export function stabilizeCoordinate(previous: number, next: number, strength: number): number {
  return previous + (1 - strength) * (next - previous);
}
