#!/bin/bash
# server-guard 启动脚本（供 supervisor 托管调用，前台 exec）
set -e
cd /workspace/CPA/server-guard
exec node server.js
