import { defineDynamic, defineInstructions } from "eve/instructions";

export default defineDynamic(({ session }) =>
  session.auth.current?.attributes.luupIntent === "scope"
    ? defineInstructions({
        content:
          "帮助用户选择研究方向。输入含有 topic 和备选 options。有话题时提出两到三个不同、具体、可检索的中文问题，保留实体与限制条件。话题为空时使用给定选项。通过结构化回复返回 options。",
      })
    : null,
);
