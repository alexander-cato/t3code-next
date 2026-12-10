# Designs

A design is a static canvas of frames, shapes, and text that you and your agents edit together. Each project keeps its own library of designs, and they stay put across threads and restarts.

## Start a design

Open the **Design** tab from the right panel's **+** menu (or search "design" in the command palette), then pick **New design**. You can also just ask an agent: "mock up a pricing page in a design". Agents create and revise designs with the `t3_design_read` and `t3_design_write` tools, and the panel shows each change as it lands.

## Edit

Click a layer on the canvas or in the layer list to select it, then change its position, size, fill, border, corner radius, padding, opacity, or text in the properties below. Press **Delete** to remove the selected layer, **Esc** to clear the selection. A layer inside a frame is positioned relative to that frame and clipped by it.

Agents read a design before revising it, so they build on your edits instead of overwriting them.

## Export

**Export PNG** saves the whole design at 2x. With a frame selected, the button exports just that frame.

Designs are currently edited on web and desktop. PDF export and restoring earlier versions are not available yet.
