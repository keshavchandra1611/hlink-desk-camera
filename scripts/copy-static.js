// Copy the renderer's HTML and CSS next to its compiled script.
const fs = require("fs"), path = require("path");
for (const f of ["index.html", "styles.css"])
  fs.copyFileSync(path.join(__dirname, "..", "src", "renderer", f), path.join(__dirname, "..", "dist", "renderer", f));
