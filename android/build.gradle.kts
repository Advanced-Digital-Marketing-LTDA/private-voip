buildscript {
    configurations.classpath { resolutionStrategy.activateDependencyLocking() }
}

plugins {
    // Kotlin stays at a version CodeQL can read (.github/workflows/codeql.yml).
    id("com.android.application") version "9.5.3" apply false
    id("org.jetbrains.kotlin.jvm") version "2.4.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.4.21" apply false
    id("info.solidsoft.pitest") version "1.19.0" apply false
}

// Every library's exact version, down to the ones libraries bring in, is in the gradle.lockfile
// files. After changing a version:
//   ./gradlew dependencies :core:dependencies :app:dependencies :testpasskeys:dependencies --write-locks
allprojects {
    dependencyLocking { lockAllConfigurations() }
}
