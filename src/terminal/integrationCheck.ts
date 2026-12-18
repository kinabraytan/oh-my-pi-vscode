export type IntegrationCheckState = {
  spawned: boolean;
  exited: boolean;
  bridgeAvailable: boolean;
  sessionEpoch: number | undefined;
  expectedEpoch: number | undefined;
  sessionConfirmed: boolean;
};

export function shouldWarnMissingIntegration(state: IntegrationCheckState): boolean {
  return (
    state.spawned &&
    !state.exited &&
    state.bridgeAvailable &&
    state.sessionEpoch === state.expectedEpoch &&
    !state.sessionConfirmed
  );
}

export function startIntegrationCheck(options: {
  timeoutMs: number;
  state: () => IntegrationCheckState;
  warn: () => void;
}): () => void {
  const timer = setTimeout(() => {
    if (shouldWarnMissingIntegration(options.state())) {
      options.warn();
    }
  }, options.timeoutMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}
