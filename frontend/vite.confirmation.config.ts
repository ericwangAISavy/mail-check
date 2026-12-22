import {readFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"
import {defineConfig} from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const root = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: path.join(root, "confirmation"),
  base: "./",
  plugins: [react(), tailwindcss(), {
    name: "offerpath-extension-icon",
    apply: "build",
    generateBundle() {
      this.emitFile({type: "asset", fileName: "offerpath-icon.png",
        source: readFileSync(path.join(root, "src/assets/offerpath-small.png"))})
    },
  }],
  resolve: {alias: {"@": path.join(root, "src")}},
  build: {outDir: path.join(root, "confirmation_dist"), emptyOutDir: true},
})
