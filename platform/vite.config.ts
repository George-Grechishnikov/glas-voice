import { defineConfig } from 'vite'

// Keep the runtime cacheable across UI releases. All four screens share
// the same stylesheet order even when opened directly from a recording.
export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'three-core', test: /[\\/]three[\\/]build[\\/]three\.core\.js$/ }
          ]
        }
      }
    }
  }
})
