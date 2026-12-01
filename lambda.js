import 'dotenv/config'
import migrateTestCases from './migrate.js';
import { configureTestRail } from './testrail.js';
import { configureTestomatio } from './testomatio.js';

// ENABLE THIS LINE TO RUN THE SCRIPT
// PASS VALID VARIABLES TO ACCESS TESTRAIL
// configureTestRail(testrailBaseUrl, username, password, projectId);


// ENABLE THIS LINE TO RUN THE SCRIPT
// PASS VALID VARIABLES TO ACCESS TESTOMATIO
// configureTestomatio(testomatioAccessToken, testomatioHost, testomatioProject);


export const handler = async (event) => {
    try {
        console.log('Configuring Testrail...');
        configureTestRail(
            event.TESTRAIL_URL,
            event.TESTRAIL_USERNAME,
            event.TESTRAIL_PASSWORD,
            event.TESTRAIL_PROJECT_ID
        );

        console.log('Configuring Testomatio...');
        let host = (event.TESTOMATIO_HOST || process.env.TESTOMATIO_HOST || 'https://app.testomat.io');
        console.log('Host...' + host);

        configureTestomatio(
            event.TESTOMATIO_TOKEN,
            host,
            event.TESTOMATIO_PROJECT,
        );

        console.log('Starting migration...');
        const result = await migrateTestCases({
            skipAttachments: event.SKIP_ATTACHMENTS ?? process.env.SKIP_ATTACHMENTS,
        });
        console.log('Migration completed:', result);
        return {
            statusCode: 200,
            body: JSON.stringify({ message: 'Migration completed successfully', result })
        };
    } catch (error) {
        console.error('Error:', error);
        return {
            statusCode: 500,
            body: JSON.stringify({ message: 'Internal Server Error', error: error.message })
        };
    }
};


