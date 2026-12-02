#!/bin/sh
# Invoked once per ECS task. Do not trace, print, or pass secrets in argv.
set +x
set -eu
umask 077

case "$1" in
  management)
    : "${DATABASE_URL:?missing database_url}" "${ASSERTION_TRUST:?missing assertion_trust}"
    owner=10002:10002
    ;;
  grafana)
    : "${ASSERTION_KEY:?missing assertion_key}" "${ADMIN_USER:?missing admin_user}" "${ADMIN_PASSWORD:?missing admin_password}"
    owner=472:472
    ;;
  aiops)
    : "${WEBHOOK_SECRET:?missing webhook_secret}" "${INTERNAL_API_KEY:?missing internal_api_key}" "${TELEGRAM_BOT_TOKEN:?missing telegram_bot_token}" "${TELEGRAM_ADMIN_CHAT_ID:?missing telegram_admin_chat_id}"
    owner=10003:10003
    ;;
  *) exit 1 ;;
esac

cd /run/secrets
write_secret() {
  file=$1
  # The directory is new and root-owned. Never overwrite an existing entry.
  (set -C; printf '%s' "$2" > "$file")
  chmod 0400 "$file"
  chown "$owner" "$file"
}

case "$1" in
  management)
    write_secret management-db-url "$DATABASE_URL"
    write_secret assertion-trust "$ASSERTION_TRUST"
    if [ -n "${AIOPS_INTERNAL_API_KEY:-}" ]; then
      write_secret aiops-internal-token "$AIOPS_INTERNAL_API_KEY"
    fi
    ;;
  grafana)
    write_secret assertion-key "$ASSERTION_KEY"
    write_secret grafana-admin-user "$ADMIN_USER"
    write_secret grafana-admin-password "$ADMIN_PASSWORD"
    ;;
  aiops)
    write_secret aiops-webhook-secret "$WEBHOOK_SECRET"
    write_secret aiops-internal-api-key "$INTERNAL_API_KEY"
    write_secret telegram-bot-token "$TELEGRAM_BOT_TOKEN"
    write_secret telegram-admin-chat-id "$TELEGRAM_ADMIN_CHAT_ID"
    if [ -n "${DEEPSEEK_API_KEY:-}" ]; then
      write_secret deepseek-api-key "$DEEPSEEK_API_KEY"
    fi
    if [ -n "${GEMINI_API_KEY:-}" ]; then
      write_secret gemini-api-key "$GEMINI_API_KEY"
    fi
    ;;
esac
