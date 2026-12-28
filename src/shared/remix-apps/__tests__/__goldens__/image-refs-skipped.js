// remix-app-creator template v1
const SPEC = {"icon":"camera","engine":{"safe":{"ecosystem":"NanoBanana","versionId":3086021},"mature":{"ecosystem":"Qwen","versionId":2558804}},"asks":[{"id":"style","kind":"image","prompt":"Style \"hi\" it's \\n \\ ${ctx.source} */ //\u2028x\u2029y\nz"},{"id":"note","kind":"text","prompt":"Anything else?","maxLength":100,"optional":true},{"id":"extra","kind":"image","prompt":"A second reference","optional":true}],"steps":[{"kind":"image","prompt":"Blend {{note}}","aspectRatio":"source","quantity":1,"input":"source","references":["extra","style"]},{"kind":"image","prompt":"Refine","aspectRatio":"1:1","quantity":1,"input":"previous","references":["style"]}]};
export default defineRemixApp({
  async run(ctx) {
    const r0 = await ctx.ask({ kind: "image", prompt: "Style \"hi\" it's \\n \\ ${ctx.source} */ //\u2028x\u2029y\nz" });
    const t1 = (await ctx.ask({ kind: "text", prompt: "Anything else?", maxLength: 100, optional: true })).trim();
    const r2 = await ctx.ask({ kind: "image", prompt: "A second reference", optional: true });
    let images = [];
    ({ images } = await ctx.workflow({ kind: "image", prompt: "Blend " + t1, images: [ctx.source, ...(r2 ? [r2] : []), ...(r0 ? [r0] : [])], aspectRatio: "source", quantity: 1 }));
    ({ images } = await ctx.workflow({ kind: "image", prompt: "Refine", images: [images[0], ...(r0 ? [r0] : [])], aspectRatio: "1:1", quantity: 1 }));
    return images;
  },
});
