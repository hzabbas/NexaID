plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Optional extra ABIs for emulator diagnostics only, e.g. `gradle assembleRelease -Pnexaid.extraAbis=x86_64`.
// Release builds stay arm64-v8a + armeabi-v7a.
val extraAbis = (project.findProperty("nexaid.extraAbis") as String?)
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
    ?: emptyList()

android {
    namespace = "com.abbashz.nexaid"
    compileSdk = 35
    ndkVersion = "26.3.11579264"

    defaultConfig {
        applicationId = "com.abbashz.nexaid"
        minSdk = 24
        targetSdk = 35
        // Must stay above every previously published build (v1.0.11 used code 6) so Android
        // treats this as an update.
        // v1.0.0 shipped as code 7; this plain re-issue of the same version must install over it.
        versionCode = 8
        versionName = "1.0.0"

        externalNativeBuild {
            cmake {
                cppFlags += "-std=c++17"
                arguments += "-DANDROID_STL=c++_shared"
            }
        }
    }

    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", *extraAbis.toTypedArray())
            isUniversalApk = false
        }
    }

    val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
    signingConfigs {
        if (!keystorePath.isNullOrBlank() && file(keystorePath).exists()) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: "nexaid-release"
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "nexaid"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: "nexaid-release"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
        }
    }

    sourceSets {
        getByName("main") {
            jniLibs.srcDirs("libs/libnode/bin")
        }
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
            pickFirsts += listOf(
                "lib/arm64-v8a/libc++_shared.so",
                "lib/armeabi-v7a/libc++_shared.so"
            ) + extraAbis.map { "lib/$it/libc++_shared.so" }
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
