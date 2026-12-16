# 一键壮锦 · 单实例版

同一进程提供手机和桌面创作台、七张实物样机与生图接口。只使用 Node.js 自带模块，无需安装运行依赖。推荐 Node.js 24，最低 22.14。

## 本地体验

在本目录运行下面的命令，打开 http://127.0.0.1:8080/ 即可编辑和导出。未提供服务端配置时，实物生图按钮会提示暂不可用。

```sh
npm test
npm start
```

测试只访问本机回环地址，使用模拟上游和临时 SQLite 文件，不会向生图服务发请求。Node.js 可能提示 node:sqlite 处于实验阶段。也可用 node server.mjs 直接启动。

## 云主机或云容器

仓库内的 render.yaml 适用于 Render Blueprint，指定新加坡免费实例、单进程和两路同时生成。手动部署时请在托管平台的私密配置中设置 IMAGE_API_KEY、IMAGE_BASE_URL 和 IMAGE_MODEL。首次部署后请核对站点域名、检查手机界面并试生成一张图。免费实例长时间空闲后会休眠，唤醒时首屏可能较慢。临时磁盘上的额度可能因重启或休眠重置。建议在生图服务端另设消费上限。

使用 Dockerfile 构建并运行一个实例，或直接运行 node server.mjs。配置 HTTPS 入口，让页面和 /api/ 走同一个域名。运行环境可设置以下变量。

| 变量 | 用途 |
| --- | --- |
| PUBLIC_ORIGIN | 填正式站点的完整 HTTPS 源地址，只含协议、域名及可选端口。也可读取平台提供的 RENDER_EXTERNAL_URL。魔搭创空间也可使用平台提供的 STUDIO_HOST。服务端严格比对浏览器 Origin。 |
| PORT、HOST | 云平台注入的端口优先，默认 8080。Dockerfile 使用 7860，直接运行 Node 默认 8080。 |
| SQLITE_PATH | 持久文件路径。容器默认 /data/quota.sqlite，本地默认 ./data/quota.sqlite。 |
| IMAGE_API_KEY、IMAGE_BASE_URL、IMAGE_MODEL、IMAGE_TIMEOUT | 只在平台的运行时密钥设置中填写。服务地址须使用 HTTPS，不带认证信息和查询参数。超时单位为秒，默认 180，最多 300。 |
| RENDER_VISITOR_DAILY、RENDER_NETWORK_DAILY、RENDER_DAILY、RENDER_CONCURRENT | 每浏览器每天最多 10 次、同网络地址 60 次、全站 120 次，默认最多 4 个并行任务。按北京时间零点重置，提交到上游即占一次。 |
| QUOTA_URL、QUOTA_SECRET | 生产站使用独立的持久计数服务和专用签名密钥，服务端传递当日匿名访客摘要。额度服务不可用时暂停提交。两项均未设置时只使用本机 SQLite。 |
| TRUSTED_PROXY_IPS | 只在已知反代地址、且反代会清空并覆盖客户端 X-Real-IP 时设置。多个精确 IP 用英文逗号分隔。默认使用 TCP 对端地址。 |

生产环境使用 NODE_ENV=production，Dockerfile 已设置。容器通过 GET /healthz 检查进程和数据库可用性。GET /api/render/status 返回的 configured 只表示有服务端配置，不核实上游账户、余额或网络连通性。

```sh
docker build -t yijian-zhuangjin .
docker run --rm -p 127.0.0.1:8080:7860 --mount type=volume,src=zj-data,dst=/data \
  -e PUBLIC_ORIGIN -e IMAGE_API_KEY -e IMAGE_BASE_URL -e IMAGE_MODEL -e IMAGE_TIMEOUT \
  yijian-zhuangjin
```

运行示例引用当前环境已设置的值。不要把密钥放在源码、镜像、构建参数或客户端页面里。使用托管平台时，挂载可由 node 用户写入的持久卷。没有持久卷时，容器重建可能清空额度计数。SQLite 适用于单实例，多个独立实例各自计算额度。

反向代理需允许 10 MiB 请求体及 18 MiB 响应。网页异步提交生图，约每两秒查询一次结果，只读查询不会再次生成或扣减额度。图片仅在服务端内存中临时保留，浏览器确认收到后删除。断线后同一访客可在两分钟内重取两次，到期即删除。请使用单个常驻进程，任务执行期间重启会丢失未取回的图片。若多个访客共用反向代理的出口地址，他们可能共享网络额度。

页面只公开固定入口和指定接口。上传图片、生成结果与历史不会写入服务端数据库。AI 生图会把所选纹样和参考图发送至配置的图像服务。网页把历史保存到当前浏览器，服务器的 SQLite 只保存匿名额度计数。
