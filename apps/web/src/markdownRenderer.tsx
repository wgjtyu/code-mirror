import { lazy, Suspense } from "react";

const MarkdownContent = lazy(() => import("./MarkdownContent"));

let preloadRequested = false;

/**
 * 首屏之后在空闲时预取 Markdown chunk。消息正文通常晚于首帧到达，
 * 提前预取可以让首次渲染几乎不经过占位状态。
 */
export function preloadMarkdownRenderer() {
  if (preloadRequested) return;
  preloadRequested = true;
  void import("./MarkdownContent");
}

/**
 * Markdown 正文渲染。解析器按需加载，未就绪时先以纯文本占位，
 * 保证内容立即可读且不改动布局容器。
 */
export function MarkdownRenderer({ text }: { text: string }) {
  return (
    <Suspense fallback={<span className="markdown-fallback">{text}</span>}>
      <MarkdownContent text={text} />
    </Suspense>
  );
}
