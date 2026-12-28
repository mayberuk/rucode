function share(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function remainingShare(used: number, high: number | null): number | null {
  if (high === null) return null;
  return high === 0 ? 0 : share(1 - used / high);
}

export function budgetState(input: {
  usedMinutes: number;
  highMinutes: number | null;
  spentUsd: number;
  highUsd: number | null;
  finishedShare: number;
}) {
  const { usedMinutes, highMinutes, spentUsd, highUsd } = input;
  const finishedShare = share(input.finishedShare);
  const overMinutes = highMinutes === null ? 0 : Math.max(0, usedMinutes - highMinutes);
  const overUsd = highUsd === null ? 0 : Math.max(0, spentUsd - highUsd);
  const spentShare = highUsd !== null && highUsd > 0 ? spentUsd / highUsd : 0;

  return {
    timeLeft: remainingShare(usedMinutes, highMinutes),
    moneyLeft: remainingShare(spentUsd, highUsd),
    workLeft: 1 - finishedShare,
    overMinutes,
    overUsd,
    pastPlan: overMinutes > 0 || overUsd > 0,
    // Decimal shares on the inclusive boundary can differ by one rounding step.
    spendingFaster: spentShare >= 0.5 && spentShare + Number.EPSILON >= finishedShare + 0.25,
  };
}
