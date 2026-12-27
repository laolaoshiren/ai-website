#!/bin/sh
set -e

echo "🚀 AI 智能网站 Docker 启动中..."

# Ensure data directories exist
mkdir -p /app/data /app/logs /app/public/images

# The server imports environment settings and reports recovery in the same process.
exec "$@"
