#!/bin/bash

# Claude Relay Service - 统一状态检查脚本
# 提供完整的系统状态概览

# 参数处理
DETAIL_MODE=false
for arg in "$@"; do
    case "$arg" in
        -h|--help)
            cat <<'EOF'
Claude Relay Service 统一状态检查脚本

用法:
  pnpm run status           查看系统概览
  pnpm run status:detail    查看包含各 API Key 用量明细的完整状态
  bash scripts/status-unified.sh [--detail|-d]
EOF
            exit 0
            ;;
        --detail|-d)
            DETAIL_MODE=true
            ;;
        *)
            echo "未知参数: $arg（可用 --help 查看用法）" >&2
            exit 2
            ;;
    esac
done

# 安全加载 .env（支持引号、空格、CRLF，避免 xargs 拆分注入）
load_dotenv() {
    local file="$1"
    [ -f "$file" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ''|\#*) continue ;;
        esac
        if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
            local key="${BASH_REMATCH[1]}"
            local val="${BASH_REMATCH[2]}"
            if [[ "$val" =~ ^\"(.*)\"$ ]]; then val="${BASH_REMATCH[1]}"; fi
            if [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
            if [ -z "${!key+x}" ] || [ -z "${!key}" ]; then
                export "${key}=${val}"
            fi
        fi
    done < "$file"
}

load_dotenv ".env"

echo "Claude Relay Service - 系统状态检查"
if [ "$DETAIL_MODE" = true ]; then
    echo "模式: 详细信息"
else
    echo "模式: 概览 (使用 pnpm run status:detail 查看详细信息)"
fi
echo "========================================"

# 获取服务配置
SERVICE_HOST=${HOST:-127.0.0.1}
SERVICE_PORT=${PORT:-3000}

if [ "$SERVICE_HOST" = "0.0.0.0" ]; then
    SERVICE_HOST="127.0.0.1"
fi

SERVICE_URL="http://${SERVICE_HOST}:${SERVICE_PORT}"

# 获取 Redis 配置（密码通过 REDISCLI_AUTH 传递，不暴露在进程命令行）
REDIS_HOST=${REDIS_HOST:-127.0.0.1}
REDIS_PORT=${REDIS_PORT:-6379}
if [ -n "$REDIS_PASSWORD" ]; then
    export REDISCLI_AUTH="$REDIS_PASSWORD"
fi

redis_cli() {
    redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" --no-auth-warning "$@"
}

# 检查 Redis 连接
echo "连接检查："
if ! command -v redis-cli > /dev/null 2>&1; then
    echo "  未检测到 redis-cli 命令，请先安装 Redis 客户端工具" >&2
    exit 1
fi
if redis_cli ping > /dev/null 2>&1; then
    echo "  Redis 连接正常 ($REDIS_HOST:$REDIS_PORT)"
else
    echo "  Redis 连接失败 ($REDIS_HOST:$REDIS_PORT)" >&2
    exit 1
fi

# 检查服务状态
if command -v curl > /dev/null 2>&1; then
    health_response=$(curl -s --connect-timeout 3 "${SERVICE_URL}/health" 2>/dev/null)
    if [ $? -eq 0 ] && [ -n "$health_response" ]; then
        health_status=$(echo "$health_response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 | head -1)
        if [ "$health_status" = "healthy" ]; then
            echo "  服务状态正常 ($SERVICE_URL)"
        else
            echo "  服务状态异常: ${health_status:-未知} ($SERVICE_URL)"
        fi
    else
        echo "  服务无法访问 ($SERVICE_URL)"
    fi
else
    echo "  curl 命令不可用，无法检查服务状态"
fi

echo ""

# 格式化数字函数（使用 awk，不依赖 bc）
format_number() {
    local num=${1:-0}
    if [ "$num" -ge 1000000 ] 2>/dev/null; then
        awk -v n="$num" 'BEGIN { printf "%.1fM", n / 1000000 }'
    elif [ "$num" -ge 1000 ] 2>/dev/null; then
        awk -v n="$num" 'BEGIN { printf "%.1fK", n / 1000 }'
    else
        echo "$num"
    fi
}

# 系统信息
echo "系统信息："

# Redis 信息
redis_info=$(redis_cli info server 2>/dev/null)
redis_memory_info=$(redis_cli info memory 2>/dev/null)

redis_version=$(echo "$redis_info" | grep '^redis_version:' | cut -d: -f2 | tr -d '\r')
redis_uptime=$(echo "$redis_info" | grep '^uptime_in_seconds:' | cut -d: -f2 | tr -d '\r')
used_memory=$(echo "$redis_memory_info" | grep '^used_memory_human:' | cut -d: -f2 | tr -d '\r')

if [ -n "$redis_version" ]; then
    echo "  Redis 版本: $redis_version"
fi

if [ -n "$redis_uptime" ]; then
    uptime_hours=$((redis_uptime / 3600))
    echo "  Redis 运行时间: $uptime_hours 小时"
fi

if [ -n "$used_memory" ]; then
    echo "  Redis 内存使用: $used_memory"
fi

# 服务信息
if [ -n "$health_response" ]; then
    uptime=$(echo "$health_response" | grep -o '"uptime":[^,}]*' | cut -d: -f2 | head -1)

    if [ -n "$uptime" ] && [ "$uptime" != "null" ]; then
        uptime_hours=$(awk -v u="$uptime" 'BEGIN { printf "%.1f", u / 3600 }' 2>/dev/null)
        if [ -n "$uptime_hours" ]; then
            echo "  服务运行时间: $uptime_hours 小时"
        fi
    fi

    # 检查端口
    if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":${SERVICE_PORT} "; then
        echo "  端口 ${SERVICE_PORT}: 正在监听"
    elif command -v netstat >/dev/null 2>&1 && netstat -ln 2>/dev/null | grep -q ":${SERVICE_PORT} "; then
        echo "  端口 ${SERVICE_PORT}: 正在监听"
    else
        echo "  端口 ${SERVICE_PORT}: 未监听"
    fi
fi

echo ""

# 并发状态
echo "并发状态："
concurrency_keys=$(redis_cli --scan --pattern "concurrency:*" 2>/dev/null)

if [ -z "$concurrency_keys" ]; then
    echo "  当前无活跃并发连接"
else
    total_concurrent=0
    active_keys=0

    while IFS= read -r key; do
        [ -z "$key" ] && continue
        count=$(redis_cli get "$key" 2>/dev/null)
        if [ -n "$count" ] && [ "$count" -gt 0 ] 2>/dev/null; then
            api_key_id=${key#concurrency:}

            if [ "$DETAIL_MODE" = true ]; then
                api_key_name=$(redis_cli hget "apikey:$api_key_id" name 2>/dev/null)
                concurrency_limit=$(redis_cli hget "apikey:$api_key_id" concurrencyLimit 2>/dev/null)

                api_key_name=${api_key_name:-"Unknown"}

                if [ -z "$concurrency_limit" ] || [ "$concurrency_limit" = "0" ]; then
                    limit_text="无限制"
                else
                    limit_text="$concurrency_limit"
                fi

                echo "  $api_key_name: $count 个并发 (限制: $limit_text)"
            fi

            total_concurrent=$((total_concurrent + count))
            active_keys=$((active_keys + 1))
        fi
    done <<< "$concurrency_keys"

    echo "  总计: $total_concurrent 个活跃并发连接 ($active_keys 个 API Key)"
fi

echo ""

# 资源统计（使用 SCAN，避免 KEYS 阻塞 Redis）
echo "资源统计："

api_keys=$(redis_cli --scan --pattern "apikey:*" 2>/dev/null | awk -F: 'NF == 2 && $2 != "hash_map"')
if [ -n "$api_keys" ]; then
    total_keys=$(printf '%s\n' "$api_keys" | wc -l | tr -d ' ')
else
    total_keys=0
fi
total_accounts=$(redis_cli --scan --pattern "claude:account:*" 2>/dev/null | awk 'NF' | wc -l | tr -d ' ')

echo "  API Key 总数: $total_keys"
echo "  Claude 账户数: $total_accounts"

# 详细模式下的使用统计
if [ "$DETAIL_MODE" = true ]; then
    echo ""
    echo "使用统计："

    today=$(date '+%Y-%m-%d')

    # 系统总体统计
    total_daily_requests=0
    total_daily_tokens=0
    total_requests=0
    total_tokens=0

    if [ -n "$api_keys" ]; then
        echo "  API Key 详情："

        while IFS= read -r key; do
            [ -z "$key" ] && continue
            api_key_id=${key#apikey:}

            api_key_name=$(redis_cli hget "apikey:$api_key_id" name 2>/dev/null)
            token_limit=$(redis_cli hget "apikey:$api_key_id" tokenLimit 2>/dev/null)
            created_at=$(redis_cli hget "apikey:$api_key_id" createdAt 2>/dev/null)

            key_total_requests=$(redis_cli hget "usage:$api_key_id" totalRequests 2>/dev/null)
            key_total_tokens=$(redis_cli hget "usage:$api_key_id" totalTokens 2>/dev/null)
            key_daily_requests=$(redis_cli hget "usage:daily:$api_key_id:$today" requests 2>/dev/null)
            key_daily_tokens=$(redis_cli hget "usage:daily:$api_key_id:$today" tokens 2>/dev/null)

            api_key_name=${api_key_name:-"Unknown"}
            token_limit=${token_limit:-0}
            key_total_requests=${key_total_requests:-0}
            key_total_tokens=${key_total_tokens:-0}
            key_daily_requests=${key_daily_requests:-0}
            key_daily_tokens=${key_daily_tokens:-0}

            if [ "$token_limit" = "0" ]; then
                limit_text="无限制"
            else
                limit_text=$(format_number "$token_limit")
            fi

            if [ -n "$created_at" ]; then
                created_date=$(echo "$created_at" | cut -d'T' -f1)
            else
                created_date="未知"
            fi

            echo "    - $api_key_name (创建: $created_date, 限制: $limit_text)"
            echo "      今日: ${key_daily_requests} 请求 / $(format_number "$key_daily_tokens") tokens"
            echo "      总计: ${key_total_requests} 请求 / $(format_number "$key_total_tokens") tokens"
            echo ""

            total_daily_requests=$((total_daily_requests + key_daily_requests))
            total_daily_tokens=$((total_daily_tokens + key_daily_tokens))
            total_requests=$((total_requests + key_total_requests))
            total_tokens=$((total_tokens + key_total_tokens))
        done <<< "$api_keys"
    fi

    echo "  系统总计:"
    echo "    今日: ${total_daily_requests} 请求 / $(format_number "$total_daily_tokens") tokens"
    echo "    总计: ${total_requests} 请求 / $(format_number "$total_tokens") tokens"
fi

echo ""
echo "状态检查完成 - $(date '+%Y-%m-%d %H:%M:%S')"

if [ "$DETAIL_MODE" = false ]; then
    echo ""
    echo "提示: 使用 'pnpm run status:detail' 查看各 API Key 用量明细"
fi
