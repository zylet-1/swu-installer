if [ "$1" = "version" ]; then echo 1.1.0; exit 0; fi

source /useremain/rinkhals/.current/tools.sh

APP_ROOT=$(dirname $(realpath $0))
PID_FILE=$APP_ROOT/run/udisk-share.pid

status() {
    PIDS=""
    if [ -f "$PID_FILE" ]; then
        PID=$(cat "$PID_FILE" 2>/dev/null)
        if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
            PIDS="$PID"
        fi
    fi
    if [ -z "$PIDS" ]; then
        for d in /proc/[0-9]*; do
            if [ "${d#/proc/}" != "$$" ] && grep -q "udisk_share.py" "$d/cmdline" 2>/dev/null; then
                PIDS="$PIDS ${d#/proc/}"
            fi
        done
        PIDS=$(echo $PIDS)
    fi
    if [ -z "$PIDS" ]; then
        report_status $APP_STATUS_STOPPED
    else
        report_status $APP_STATUS_STARTED "$PIDS"
    fi
}

start() {
    log "Starting UDisk Share on port 7138"
    mkdir -p $APP_ROOT/run $APP_ROOT/share
    nohup python $APP_ROOT/udisk_share.py > $APP_ROOT/run/udisk-share.log 2>&1 &
    echo $! > "$PID_FILE"
}

stop() {
    if [ -f "$PID_FILE" ]; then
        kill $(cat "$PID_FILE") 2>/dev/null
        rm -f "$PID_FILE"
    fi
}

case "$1" in
    status) status ;;
    start) start ;;
    stop) stop ;;
    *) echo "Usage: $0 {status|start|stop|version}" >&2; exit 1 ;;
esac
