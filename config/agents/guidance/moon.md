# moon

In a project that uses moon, build, test and run other tasks through its
moon tasks, even for a quick check; a result from outside moon can differ from
what the real task does.

- Follow the project's instructions for invoking moon. Otherwise use the
  version its tool manager or package lockfile pins. If the pins disagree,
  report the conflict rather than choosing one. A global `moon` on `PATH`
  may be a different version.
- Before running a `moon run` command, or writing one into docs, run
  `moon project <id>` with that executable to see the project's resolved
  tasks, rather than assuming their names. To change a task, its "Inherits
  from" list shows which `.moon/tasks/*.yml` file defines it.
- Moon caches task results. When a task returns a cached result after you've
  changed something it should depend on, or `--force` seems needed to rerun
  it, find out why moon thinks nothing has changed: the task's `inputs`
  probably leave out something it depends on. Fix them as part of the work,
  or report it if they belong to someone else's task.
- Keep the machine responsive. When a task's tool already spreads its work
  across worker processes, as most test runners do, run one such task at a
  time: pass `--concurrency` to `moon run` to limit how many tasks moon fans
  out to worker processes.
