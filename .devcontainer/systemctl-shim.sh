#!/usr/bin/env bash
# Intelligent systemctl shim for container environments
set -e

if [ -d "/run/systemd/system" ]; then
    exec /bin/systemctl "$@"
fi

ACTION="$1"
UNIT="$2"
SERVICE="${UNIT%.service}"

case "$ACTION" in
    start|stop|restart|reload|force-reload)
        if [ -n "$SERVICE" ]; then
            exec service "$SERVICE" "$ACTION"
        fi
        ;;
    status)
        if [ -n "$SERVICE" ]; then
            exec service "$SERVICE" status
        else
            exec service --status-all
        fi
        ;;
    is-active)
        if service "$SERVICE" status >/dev/null 2>&1; then
            echo "active"
            exit 0
        else
            echo "inactive"
            exit 3
        fi
        ;;
    is-enabled)
        echo "enabled"
        exit 0
        ;;
    enable)
        if command -v update-rc.d >/dev/null 2>&1 && [ -n "$SERVICE" ]; then
            update-rc.d "$SERVICE" defaults >/dev/null 2>&1 || true
        fi
        echo "Synchronizing state of $SERVICE with SysV service script."
        exit 0
        ;;
    disable)
        if command -v update-rc.d >/dev/null 2>&1 && [ -n "$SERVICE" ]; then
            update-rc.d "$SERVICE" disable >/dev/null 2>&1 || true
        fi
        echo "Disabled $SERVICE."
        exit 0
        ;;
    daemon-reload)
        exit 0
        ;;
    list-units|list-unit-files)
        exec service --status-all
        ;;
    *)
        if [ -n "$SERVICE" ]; then
            exec service "$SERVICE" "$ACTION"
        else
            exec service --status-all
        fi
        ;;
esac
