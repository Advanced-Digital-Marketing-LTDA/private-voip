pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "private-phone"
include(":core")
include(":app")
// A stand-in passkey app for the emulator tests; never part of the app.
include(":testpasskeys")
// A stand-in ntfy app, likewise.
include(":testpush")
