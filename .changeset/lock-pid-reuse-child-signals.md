---
'localup': patch
---

A lock is live only while its zellij session runs, or its pid is alive AND that process did not start after the lock's `startedAt` (Linux `/proc`, macOS `ps`; the pid alone on Windows), so a pid reused by an unrelated process no longer keeps a dead lock alive and makes `start` attach to nothing. The child fallback of `start` and `run` (Windows, Node older than 22.15) now waits out SIGINT and SIGHUP (SIGINT and SIGBREAK on Windows), forwards SIGTERM to the command, and dies of the signal its command died of instead of exiting 1.
