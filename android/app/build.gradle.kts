plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

/** The one place the application id comes from (gradle.properties `clusty.applicationId`). */
val clustyApplicationId: String = providers.gradleProperty("clusty.applicationId").get()

/**
 * Release signing lives outside the repo. Each value comes from an environment variable or from a
 * Gradle property (put it in ~/.gradle/gradle.properties, never in this repo). Without a store file and
 * password the release build stays unsigned and the debug build is untouched. See docs/RELEASING.md.
 */
fun releaseSigningValue(env: String, prop: String): String? =
    (providers.environmentVariable(env).orNull ?: providers.gradleProperty(prop).orNull)?.takeIf { it.isNotBlank() }

val releaseStoreFile = releaseSigningValue("CLUSTY_RELEASE_STORE_FILE", "clusty.release.storeFile")
val releaseStorePassword = releaseSigningValue("CLUSTY_RELEASE_STORE_PASSWORD", "clusty.release.storePassword")
val releaseKeyAlias = releaseSigningValue("CLUSTY_RELEASE_KEY_ALIAS", "clusty.release.keyAlias") ?: "clusty"
val releaseKeyPassword = releaseSigningValue("CLUSTY_RELEASE_KEY_PASSWORD", "clusty.release.keyPassword")
    ?: releaseStorePassword
val hasReleaseSigning = releaseStoreFile != null && releaseStorePassword != null

android {
    namespace = "dev.clusty.app"
    // termlib 0.4.0 and Compose 1.13 need Android 37.1 or later to compile against.
    compileSdk = 37
    compileSdkMinor = 2

    defaultConfig {
        applicationId = clustyApplicationId
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFile!!.replaceFirst(Regex("^~(?=/)"), System.getProperty("user.home")))
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources.excludes += setOf("META-INF/versions/9/OSGI-INF/MANIFEST.MF", "META-INF/DEPENDENCIES")
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)

    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.bouncycastle)
    implementation(libs.androidx.biometric)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    implementation(libs.mlkit.barcode)
    implementation(libs.termlib)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.tls)
    testImplementation(libs.okhttp.mockwebserver)
}
