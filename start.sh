#!/bin/bash
# iFinD Market Analysis - Time-aware launcher
#
# Morning (9:00-11:59): 9:45 combat check (--945)
# Other times: Full market analysis
#
# Usage: bash start.sh
#        chmod +x start.sh && ./start.sh

set -euo pipefail

cd "$(dirname "$0")"

echo "====================================================="
echo "   [iFinD] Market Analysis Tool"
echo "   $(date '+%Y-%m-%d %H:%M:%S')"
echo "====================================================="
echo ""

# --- Check dependencies ---
if ! command -v node &>/dev/null; then
    echo "[FAIL] Node.js not found! Please install Node.js 18+"
    exit 1
fi

if [ ! -f "mcp_config.json" ]; then
    echo "[FAIL] mcp_config.json not found!"
    exit 1
fi

# --- Time-based mode selection ---
HOUR=$(date +%H)

# Remove leading zero for arithmetic comparison
HOUR=$((10#$HOUR))

if [ "$HOUR" -ge 9 ] && [ "$HOUR" -lt 12 ]; then
    echo "[MODE] 9:45 Morning Combat Check (--945)"
    echo ""
    node src/market_analysis.js --945
else
    echo "[MODE] Full Market Analysis"
    echo ""
    node src/market_analysis.js
fi

EXIT_CODE=$?
echo ""

if [ $EXIT_CODE -eq 0 ]; then
    echo "====================================================="
    echo "   [DONE] Task completed successfully"
    echo "====================================================="
else
    echo "====================================================="
    echo "   [FAIL] Task failed (exit code: $EXIT_CODE)"
    echo "====================================================="
fi

exit $EXIT_CODE
