---
'localup': patch
---

A lock is live only while its zellij session runs, or its pid is alive AND is still the process that took the lock: the lock now records that process's start (`pidStart`: boot id and start ticks from `/proc` on Linux, `ps` start time on macOS), and a lock from 0.1.1 is matched on its `startedAt` (the process may not have started after it). The pid alone decides on Windows. A pid reused by an unrelated process no longer keeps a dead lock alive and makes `start` attach to nothing. The child fallback of `start` and `run` (Windows, Node older than 22.15) now waits out SIGINT and SIGHUP (SIGINT and SIGBREAK on Windows), forwards SIGTERM to the command, and dies of the signal its command died of instead of exiting 1.
