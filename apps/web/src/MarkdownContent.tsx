import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// 插件数组固定在模块级，避免每次渲染新建数组。
const MARKDOWN_PLUGINS = [remarkGfm];

/**
 * Markdown 渲染器单独成块：它依赖的解析器栈约占首屏脚本的 14%，
 * 只有真正展示消息正文时才需要。本模块由 markdownRenderer 懒加载。
 */
export default function MarkdownContent({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS}>{text}</ReactMarkdown>;
}
