// Lint rule tars/sprite-owner: TARS's sprite classes are written by TarsMark alone. Redesigns that
// wrote them by hand dropped TARS from one place after another (a566be3, b568841, 82467ac).
import { definePlugin, defineRule } from "vite-plus/lint/plugins";

const OWNER = "src/components/TarsMark.tsx";
const CLASS = /(?<![\w-])tars-(?:sprite|mark)(?![\w-])/;
const found = (text: unknown) => (typeof text === "string" ? CLASS.exec(text)?.[0] : undefined);

const rule = defineRule({
  meta: {
    type: "problem",
    messages: {
      handWritten:
        'TARS 圖示的 class「{{name}}」只能由 TarsMark 寫出。畫圖示改用 <TarsMark pose="rolling" | "standing" | "still" />（apps/web/src/components/TarsMark.tsx）；測試裡找圖示用同一個檔案的 tarsMarkSelector(pose)。',
    },
  },
  create(context) {
    if (context.filename.endsWith(OWNER)) return {};
    return {
      Literal(node) {
        const name = found(node.value);
        if (name !== undefined) context.report({ node, messageId: "handWritten", data: { name } });
      },
      TemplateElement(node) {
        const name = found(node.value.cooked);
        if (name !== undefined) context.report({ node, messageId: "handWritten", data: { name } });
      },
    };
  },
});

export default definePlugin({ meta: { name: "tars" }, rules: { "sprite-owner": rule } });
