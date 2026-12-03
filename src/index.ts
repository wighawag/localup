export {
	LocalupError,
	parsePortsEnv,
	parseVarsEnv,
	formatEnv,
	invalidValueReason,
	isValidName,
	type EnvEntry,
} from './envfile.js';
export {
	parseConfig,
	CORE_NAMES,
	isReservedName,
	MODES,
	type LocalupConfig,
	type Mode,
} from './config.js';
export {
	allocatePorts,
	bindProbe,
	DEFAULT_PORT_RANGE,
	findFreeBlock,
	hashedBase,
	pathHash,
	type PortProbe,
	type PortRange,
	type StoredPorts,
} from './ports.js';
export {sessionName} from './session.js';
export {
	canReplaceProcess,
	exitAs,
	handOver,
	runAsChild,
	resolveCommand,
	shimTarget,
	which,
} from './exec.js';
export {
	clean,
	env,
	envEntries,
	findRoot,
	reset,
	run,
	start,
	status,
	stop,
	strayWarnings,
	type Deps,
	type ExitStatus,
} from './localup.js';
export {
	lockPidAlive,
	processStart,
	systemLockPidAlive,
	type LockOwner,
	type PidProbe,
	type ProcessStart,
} from './liveness.js';
