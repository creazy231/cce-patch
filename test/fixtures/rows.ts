// Synthetic stand-ins for the sessions list's row component in the Claude Code webview bundle,
// written by hand for the status dot tests (status-dots.test.ts). They copy only the *shape* of the
// row (2.1.220, 2.1.340 and 2.1.341), with different minified names. Not extension code.
//
// Each snippet defines the row as `Rw`. They run under `evaluate` (remote-bridge/test/fixtures/
// bundles.ts) with a fake JSX runtime, so a test can check what the patched row renders.

/** The sessions list's CSS module, which the patch finds the row by. */
const CSS = `var Qs={sessionItem:"sessionItem_Tq83Lm",active:"active_Tq83Lm",sessionName:"sessionName_Tq83Lm"};`;

/** 2.1.220 shape: forwardRef, a few handler props, then the children; the first child a name span. */
export const ROW_220 =
  CSS +
  `var Rw=fR(function({session:e,isActive:a,isRenaming:r,onClick:c,onMouseMove:m},f){uS();let g=uR(null);` +
  `return J$("button",{ref:f,className:\`\${Qs.sessionItem} \${a?Qs.active:""}\`,onClick:r?void 0:c,onMouseMove:m,` +
  `children:[r?j$("span",{ref:g,className:Qs.sessionName,contentEditable:!0,children:e.title.value}):` +
  `j$("span",{className:Qs.sessionName,children:e.title.value})]})});`;

/** 2.1.340 shape: `id` before `isActive`, a handler prop each, and a component before the name span. */
export const ROW_340 =
  CSS +
  `var Rw=fR(function({session:e,id:i,isActive:a,isHighlighted:h,isRenaming:r,onClick:c,onContextMenu:x,` +
  `onFocus:o,onKeyDown:k,onMouseMove:m,draggable:g,onDragStart:s,onDragEnd:d,openState:p},f){uS();let n=uR(null);` +
  `return J$("button",{ref:f,id:i,className:\`\${Qs.sessionItem} \${a?Qs.active:""}\`,"aria-current":a||void 0,` +
  `"data-highlighted":h||void 0,onClick:r?void 0:c,onContextMenu:r?void 0:x,onFocus:o,onKeyDown:r?void 0:k,` +
  `onMouseMove:m,draggable:g,onDragStart:g?s:void 0,onDragEnd:g?d:void 0,title:void 0,` +
  `children:[p&&j$(Kw,{state:p}),j$("span",{className:Qs.sessionName,children:e.title.value})]})});`;

/**
 * 2.1.341 shape: a memo'd row that gets `refs` and `actions` instead of a handler prop each, so the
 * button's handlers are written inline and its `children:[` sits well over 600 characters after
 * its `className`. The first child is a longer expression before the first span.
 */
export const ROW_341 =
  CSS +
  `var Rw=Mm(function({session:e,id:i,index:x,refs:q,actions:u,isActive:a,isHighlighted:h,isSelected:l,` +
  `isRenaming:r,draggable:g,openState:p,liveElsewhere:w}){uS();let n=uR(null),[o,y]=uT(!1);` +
  `return J$("button",{ref:(v)=>{if(v)q.set(x,v)},id:i,className:\`\${Qs.sessionItem} \${a?Qs.active:""}\`,` +
  `"aria-label":e.title.value,"aria-current":a||void 0,"aria-description":l?"Selected":void 0,` +
  `"data-highlighted":h||void 0,"data-found":void 0,onClick:r?void 0:(v)=>u.current?.onClick(v,e),` +
  `onContextMenu:r?void 0:(v)=>u.current?.onContextMenu(v,e),onMouseOver:o?void 0:()=>y(!0),` +
  `onFocus:()=>{y(!0),u.current?.onFocus(x)},onBlur:()=>y(!1),onKeyDown:r?void 0:(v)=>u.current?.onKeyDown(v,e),` +
  `onMouseMove:()=>u.current?.onMouseMove(x),draggable:g,onDragStart:g?(v)=>u.current?.onDragStart(v,e):void 0,` +
  `onDragEnd:g?()=>u.current?.onDragEnd():void 0,` +
  `title:e.remote?"A session that runs on another machine: its history may not open here.":void 0,` +
  `children:[(Ww()?Xq?.workDot(e):null)||p&&j$(Kw,{state:p,ring:w!==void 0&&p!=="unread",title:Zd(p,w)}),` +
  `r?j$("span",{ref:n,className:Qs.sessionName,role:"textbox",contentEditable:!0,children:e.title.value},"edit"):` +
  `j$("span",{className:Qs.sessionName,children:e.title.value},"view")]})});`;

/** Every row shape, by version. */
export const ROWS = { "2.1.220": ROW_220, "2.1.340": ROW_340, "2.1.341": ROW_341 } as const;
