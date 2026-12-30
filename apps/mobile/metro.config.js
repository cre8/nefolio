// The ids that Sentry finds the source maps with, only when errors are reported. Otherwise the defaults of Expo
const { getDefaultConfig } = require('expo/metro-config')
const { getSentryExpoConfig } = require('@sentry/react-native/metro')

module.exports = process.env.SENTRY_DSN ? getSentryExpoConfig(__dirname) : getDefaultConfig(__dirname)
