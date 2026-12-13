#!/usr/bin/env python3
"""Example Doorman gate script.

The whole contract is: exit code plus a small JSON object on stdout.

    exit != 0                      -> the run is "failed"; no agent starts
    stdout is not JSON / no launch -> "invalid_contract"; no agent starts
    {"launch": false}              -> "quiet"; no agent starts
    {"launch": true, "prompt": ..} -> create (or message) an agent; "launched"

This demo looks at a trigger file. Put some text in it and the next scheduled run
asks an agent to handle that text; empty or missing keeps the run quiet.

Try it:

    python3 examples/gate.py /tmp/doorman-demo-trigger
    echo "Review the new support tickets" > /tmp/doorman-demo-trigger
    python3 examples/gate.py /tmp/doorman-demo-trigger

Set DOORMAN_DEMO_FAIL=1 to see the "failed" path.
"""

import json
import os
import sys


def main() -> int:
    if os.environ.get("DOORMAN_DEMO_FAIL") == "1":
        print("demo failure requested by DOORMAN_DEMO_FAIL", file=sys.stderr)
        return 3

    trigger = (
        sys.argv[1]
        if len(sys.argv) > 1
        else os.environ.get("DOORMAN_DEMO_TRIGGER", "/tmp/doorman-demo-trigger")
    )

    try:
        with open(trigger, "r", encoding="utf-8") as handle:
            work = handle.read().strip()
    except FileNotFoundError:
        work = ""

    if not work:
        print(json.dumps({"launch": False, "reason": f"no work item in {trigger}"}))
        return 0

    print(
        json.dumps(
            {
                "launch": True,
                "title": "Doorman demo work item",
                "prompt": (
                    "A Doorman job found a new work item. Handle it:\n\n"
                    f"{work}"
                ),
                "reason": f"trigger file {trigger} has content",
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())